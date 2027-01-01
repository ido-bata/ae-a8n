/**
 * After Effects "app state" registry scrub — macOS (#466).
 *
 * `dvacore::appstatemanager` records every After Effects session under
 * `AppStates` in the `com.Adobe.After Effects` preference domain (the
 * unversioned domain shared by all AE years — each entry carries
 * `ProcessID`, `AppState`, `SessionDuration` and an `OriginalMetadata`
 * JSON blob naming `source.version`). A session that ends without its
 * clean-shutdown write — `SIGKILL` being the case that matters here —
 * leaves a record the next launch reads as "a crash was detected in the
 * previous session", and `CEggApp::BirthPrefs` answers with the
 * Crash Repair Options modal (`$$$/AE/EGG/Alert/CrashDetected`). That
 * modal is AX-invisible, parks the main thread in
 * `UI_MessageBox::RunModal`, and blocks every later launch the same way:
 * each force-terminated host re-arms the dialog for the next one.
 *
 * Verified on real host 2026-11-29 (AE 2027.0.0.78, issue #466): five
 * consecutive launches sat in the modal; deleting the killed sessions'
 * `AppStates` entries produced a clean launch to the main window, and a
 * following `SIGKILL` re-armed the identical dialog — the loop, end to
 * end. Deleting the dead session's entries is the disarm: a session that
 * no longer exists cannot be "the previous session" that crashed.
 *
 * The edit goes through `defaults export`/`import` (cfprefsd), never a
 * direct plist write — the preferences daemon owns this file and would
 * otherwise restore its cached copy over the change.
 *
 * #477 extends the same machinery to the launch side: deaths that bypass
 * terminate/rebuild — `SIGKILL`, a crash, an external kill — leave the
 * same records behind, and the *next* launch (which has no dead pid to
 * scrub by) is the one that arms BirthPrefs. `sweepSessionAppStates`
 * therefore selects by version prefix plus a live-session predicate:
 * an entry survives only while a live After Effects process of that
 * version still holds its `ProcessID`.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeOrStorageError } from "../storage-diagnostic.js";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { errorMessage } from "../../errors.js";
import { darwinAppPath } from "../../driver/hosts/host-terminate.js";
import { aeVersionFromMacBundle } from "../../driver/dispatch/dispatcher-transport.js";
import type { HostProcess } from "../../driver/hosts/host-processes.js";

/** The preference domain `appstatemanager` writes `AppStates` into. */
export const AE_APP_STATE_DOMAIN = "com.Adobe.After Effects";

export type AppStateScrubOutcome =
  /** Matching entries were removed and the domain re-imported. */
  | { readonly kind: "scrubbed"; readonly removed: readonly string[] }
  /** No domain, no `AppStates`, or nothing matched the dead pid. */
  | { readonly kind: "absent" }
  /** The registry could not be read or written; nothing was changed. */
  | { readonly kind: "failed"; readonly detail: string };

export type AppStateSweepOutcome =
  /** Stale entries were removed and the domain re-imported. */
  | { readonly kind: "swept"; readonly removed: readonly string[] }
  /** No domain, no `AppStates`, or every matching entry is live. */
  | { readonly kind: "absent" }
  /** The registry could not be read or written; nothing was changed. */
  | { readonly kind: "failed"; readonly detail: string };

/** Runs one command, resolves with stdout, rejects on any failure. */
export type RegistryCommand = (
  file: string,
  args: readonly string[],
) => Promise<string>;

const defaultRun: RegistryCommand = (file, args) =>
  new Promise((resolvePromise, rejectPromise) => {
    execFile(
      file,
      [...args],
      { timeout: 15_000, windowsHide: true, encoding: "utf-8" },
      (error, stdout, stderr) => {
        if (error === null) {
          resolvePromise(String(stdout));
        } else {
          rejectPromise(
            new Error(
              `${file} failed: ${errorMessage(error)}` +
                (stderr ? ` (${String(stderr).trim()})` : ""),
            ),
          );
        }
      },
    );
  });

/**
 * The `major.minor` prefix an install's AE version identifies
 * (`"27.0"`, `"27.0x78"`, `"26.5.3"` → `"26.5"`), or null when the string
 * carries no `major.minor` shape. Matched against `source.version` in an
 * entry's `OriginalMetadata` (`"27.0.0.78"`) as `<prefix>.`-prefixed —
 * precise enough that AE 2026's `26.5.x` records can never satisfy a
 * 2027 scrub, and loose enough for build-suffixed bundle versions.
 */
export function marketingVersionPrefix(version: string): string | null {
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  return match === null ? null : `${match[1]}.${match[2]}`;
}

type AppStateEntry = {
  readonly ProcessID?: unknown;
  readonly OriginalMetadata?: unknown;
};

function entrySourceVersion(entry: AppStateEntry): string | null {
  if (typeof entry.OriginalMetadata !== "string") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(entry.OriginalMetadata);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const version = (parsed as Record<string, unknown>)["source.version"];
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

function versionMatches(sourceVersion: string | null, prefix: string): boolean {
  return sourceVersion !== null && (sourceVersion === prefix || sourceVersion.startsWith(`${prefix}.`));
}

/**
 * The `AppStates` keys naming sessions of `pid`. A `versionPrefix` of
 * null matches on pid alone — the pid is the killed process's own
 * identity and only an After Effects writes these records, so the extra
 * guard is belt-and-braces for a recycled pid, not the primary key.
 */
export function selectSessionAppStateIds(
  appStates: unknown,
  pid: number,
  versionPrefix: string | null,
): string[] {
  if (typeof appStates !== "object" || appStates === null) {
    return [];
  }
  const ids: string[] = [];
  for (const [id, raw] of Object.entries(appStates as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const entry = raw as AppStateEntry;
    if (entry.ProcessID !== pid) {
      continue;
    }
    if (versionPrefix !== null && !versionMatches(entrySourceVersion(entry), versionPrefix)) {
      continue;
    }
    ids.push(id);
  }
  return ids.sort();
}

/**
 * The `AppStates` keys naming sessions of `versionPrefix` whose recorded
 * `ProcessID` is NOT a live session — the launch-side sweep's selector
 * (#477). An entry survives only while `isLiveSessionPid` proves the pid
 * still belongs to a running After Effects of that version; a dead pid,
 * a pid recycled by a non-AE process, and an entry whose `ProcessID` is
 * missing or unreadable all count as stale, because none of them can be
 * "the previous session" a live host would crash-report against.
 */
export function selectStaleAppStateIds(
  appStates: unknown,
  versionPrefix: string,
  isLiveSessionPid: (pid: number) => boolean,
): string[] {
  if (typeof appStates !== "object" || appStates === null) {
    return [];
  }
  const ids: string[] = [];
  for (const [id, raw] of Object.entries(appStates as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const entry = raw as AppStateEntry;
    if (!versionMatches(entrySourceVersion(entry), versionPrefix)) {
      continue;
    }
    const pid = entry.ProcessID;
    if (typeof pid === "number" && isLiveSessionPid(pid)) {
      continue;
    }
    ids.push(id);
  }
  return ids.sort();
}

type AppStateDomainEdit =
  | { readonly kind: "edited"; readonly removed: readonly string[] }
  | { readonly kind: "absent" }
  | { readonly kind: "failed"; readonly detail: string };

/**
 * The shared `defaults export` → `plutil` → filter → `plutil` →
 * `defaults import` dance behind both scrub (#466) and sweep (#477).
 * `select` names the `AppStates` keys to delete; everything else in the
 * domain is written back untouched.
 */
async function editAppStatesDomain(input: {
  readonly select: (appStates: unknown) => string[];
  readonly domain?: string;
  readonly preferencesDir?: string;
  readonly run?: RegistryCommand;
  readonly tempDir?: string;
}): Promise<AppStateDomainEdit> {
  const domain = input.domain ?? AE_APP_STATE_DOMAIN;
  const run = input.run ?? defaultRun;
  // A domain with no plist file holds no AppStates; `defaults export`
  // would fail on it, so the absence is answered before any command runs.
  const preferencesDir =
    input.preferencesDir ?? join(homedir(), "Library", "Preferences");
  if (!existsSync(join(preferencesDir, `${domain}.plist`))) {
    return { kind: "absent" };
  }
  const work = mkdtempSync(join(input.tempDir ?? tmpdir(), "a8n-appstate-"));
  const exported = join(work, "domain.plist");
  const jsonPath = join(work, "domain.json");
  const updatedJson = join(work, "domain-updated.json");
  const updatedPlist = join(work, "domain-updated.plist");
  try {
    await run("defaults", ["export", domain, exported]);
    await run("plutil", ["-convert", "json", "-o", jsonPath, exported]);
    const document: unknown = JSON.parse(readFileSync(jsonPath, "utf-8"));
    if (typeof document !== "object" || document === null) {
      return { kind: "failed", detail: "the exported domain plist was not a JSON object" };
    }
    const root = document as Record<string, unknown>;
    const removed = input.select(root["AppStates"]);
    if (removed.length === 0) {
      return { kind: "absent" };
    }
    const appStates = root["AppStates"] as Record<string, unknown>;
    for (const id of removed) {
      delete appStates[id];
    }
    const contents = `${JSON.stringify(document)}\n`;
    writeOrStorageError(
      updatedJson,
      () => writeFileSync(updatedJson, contents, "utf-8"),
      Buffer.byteLength(contents, "utf-8"),
    );
    await run("plutil", ["-convert", "xml1", "-o", updatedPlist, updatedJson]);
    await run("defaults", ["import", domain, updatedPlist]);
    return { kind: "edited", removed };
  } catch (error) {
    return { kind: "failed", detail: errorMessage(error) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Remove every `AppStates` entry belonging to the dead session `pid`
 * from the `com.Adobe.After Effects` domain. Best-effort by contract:
 * the caller decides how a `failed` outcome is reported; nothing here
 * throws for a missing domain, a missing key, or an unreadable plist.
 */
export async function scrubSessionAppStates(input: {
  readonly pid: number;
  /** `major.minor` prefix (see `marketingVersionPrefix`), or null for pid-only. */
  readonly versionPrefix?: string | null;
  readonly domain?: string;
  /** `~/Library/Preferences` — overridable so tests never touch the real one. */
  readonly preferencesDir?: string;
  readonly run?: RegistryCommand;
  readonly tempDir?: string;
}): Promise<AppStateScrubOutcome> {
  const edit = await editAppStatesDomain({
    select: (appStates) =>
      selectSessionAppStateIds(appStates, input.pid, input.versionPrefix ?? null),
    ...(input.domain === undefined ? {} : { domain: input.domain }),
    ...(input.preferencesDir === undefined ? {} : { preferencesDir: input.preferencesDir }),
    ...(input.run === undefined ? {} : { run: input.run }),
    ...(input.tempDir === undefined ? {} : { tempDir: input.tempDir }),
  });
  if (edit.kind === "failed") {
    return { kind: "failed", detail: edit.detail };
  }
  if (edit.kind === "absent") {
    return { kind: "absent" };
  }
  return { kind: "scrubbed", removed: edit.removed };
}

/**
 * Remove every `AppStates` entry of `versionPrefix` whose `ProcessID` is
 * not provably a live After Effects session — the launch-side sweep
 * (#477). `isLiveSessionPid` is the liveness proof: it must answer true
 * only for a pid the process census shows running an After Effects of
 * that version (a recycled pid owned by anything else is dead for this
 * purpose). Entries for live sessions are kept; entries for dead or
 * unverifiable pids are removed so the next launch cannot re-arm the
 * BirthPrefs modal. Same best-effort contract as `scrubSessionAppStates`.
 */
export async function sweepSessionAppStates(input: {
  /** `major.minor` prefix (see `marketingVersionPrefix`). */
  readonly versionPrefix: string;
  readonly isLiveSessionPid: (pid: number) => boolean;
  readonly domain?: string;
  /** `~/Library/Preferences` — overridable so tests never touch the real one. */
  readonly preferencesDir?: string;
  readonly run?: RegistryCommand;
  readonly tempDir?: string;
}): Promise<AppStateSweepOutcome> {
  const edit = await editAppStatesDomain({
    select: (appStates) =>
      selectStaleAppStateIds(appStates, input.versionPrefix, input.isLiveSessionPid),
    ...(input.domain === undefined ? {} : { domain: input.domain }),
    ...(input.preferencesDir === undefined ? {} : { preferencesDir: input.preferencesDir }),
    ...(input.run === undefined ? {} : { run: input.run }),
    ...(input.tempDir === undefined ? {} : { tempDir: input.tempDir }),
  });
  if (edit.kind === "failed") {
    return { kind: "failed", detail: edit.detail };
  }
  if (edit.kind === "absent") {
    return { kind: "absent" };
  }
  return { kind: "swept", removed: edit.removed };
}

/**
 * The production scrub every "the recorded host is proven gone" path
 * shares (#466): terminate and rebuild both prove the owned pid is dead
 * before relaunching or recording, and either way the dead session's
 * `AppStates` record must not survive to re-arm the BirthPrefs modal on
 * the next launch.
 *
 * macOS only — every other platform returns no evidence. The killed
 * install's `major.minor` version prefix is resolved from the recorded
 * executable's bundle; an unreadable bundle degrades to a pid-only
 * match, which is still safe because only an After Effects writes these
 * records and the pid is the proven-dead process's own.
 *
 * Returns audit lines for the caller's evidence; a `failed` outcome
 * rejects so the caller records it — the process is already gone, so
 * callers must treat the rejection as evidence, never as their own
 * failure.
 */
export async function scrubRecordedHostAppStates(
  platform: NodeJS.Platform,
  input: { readonly pid: number; readonly executable: string },
  run?: RegistryCommand,
): Promise<readonly string[]> {
  if (platform !== "darwin") {
    return [];
  }
  let versionPrefix: string | null = null;
  const app = darwinAppPath(input.executable);
  if (app !== null) {
    try {
      versionPrefix = marketingVersionPrefix(aeVersionFromMacBundle(app));
    } catch {
      versionPrefix = null;
    }
  }
  const outcome = await scrubSessionAppStates({
    pid: input.pid,
    versionPrefix,
    ...(run === undefined ? {} : { run }),
  });
  if (outcome.kind === "failed") {
    throw new Error(outcome.detail);
  }
  if (outcome.kind === "absent") {
    return [];
  }
  return outcome.removed.map(
    (id) =>
      `removed stale app-state session record ${id} ` +
      `(pid ${input.pid}) so the next launch cannot re-arm the crash-repair modal`,
  );
}

/**
 * The production launch-side sweep (#477), run by the script-invocation
 * transport before an owned macOS launch may start After Effects.
 *
 * Scope is the target install's `major.minor` version prefix: only
 * `AppStates` entries whose `source.version` matches are candidates, so
 * another AE year's records are untouched until that year's own launch
 * sweeps them. An entry is stale when its `ProcessID` is not a live
 * After Effects process *of that version* — verified against a fresh
 * process census: the pid must be running, owned by the session's user,
 * and its executable must resolve to an After Effects `.app` whose
 * `CFBundleShortVersionString` carries the same prefix. A recycled pid
 * owned by a non-AE process therefore counts as dead, and an entry
 * whose liveness cannot be proven is removed — the modal it would arm
 * is the failure this sweep exists to prevent.
 *
 * `processes` is a thunk so the census runs only when the domain actually
 * holds candidate entries — a clean launch pays one `defaults export`,
 * not a second `ps`. macOS only; every other platform returns no
 * evidence. Resolves with audit lines; a `failed` outcome rejects so
 * the caller records it — the launch itself must never fail on this.
 */
export async function sweepStaleLaunchAppStates(
  platform: NodeJS.Platform,
  input: {
    /** The install's host executable; its bundle names the version scope. */
    readonly executable: string;
    /** Fresh process census, invoked lazily on the first candidate pid. */
    readonly processes: () => readonly HostProcess[];
    /** The session user's uid; -1/undefined disables the uid check. */
    readonly sessionUid?: number;
    readonly preferencesDir?: string;
    readonly run?: RegistryCommand;
    readonly tempDir?: string;
  },
): Promise<readonly string[]> {
  if (platform !== "darwin") {
    return [];
  }
  const app = darwinAppPath(input.executable);
  if (app === null) {
    return [
      `app-state sweep skipped: ${input.executable} is not inside an .app bundle`,
    ];
  }
  let versionPrefix: string | null = null;
  try {
    versionPrefix = marketingVersionPrefix(aeVersionFromMacBundle(app));
  } catch {
    versionPrefix = null;
  }
  if (versionPrefix === null) {
    return [
      `app-state sweep skipped: cannot read a major.minor version from ${app}`,
    ];
  }
  // The census and each candidate executable's bundle version are read
  // once and cached: `isLiveSessionPid` runs once per matching entry.
  let census: ReadonlyMap<number, HostProcess> | null = null;
  const prefixByApp = new Map<string, string | null>();
  const isLiveSessionPid = (pid: number): boolean => {
    if (census === null) {
      const byPid = new Map<number, HostProcess>();
      for (const process of input.processes()) {
        byPid.set(process.pid, process);
      }
      census = byPid;
    }
    const live = census.get(pid);
    if (live === undefined) {
      return false;
    }
    if (
      live.uid !== undefined &&
      input.sessionUid !== undefined &&
      input.sessionUid >= 0 &&
      live.uid !== input.sessionUid
    ) {
      return false;
    }
    const liveApp = darwinAppPath(live.executable);
    if (liveApp === null || !/after effects/i.test(liveApp)) {
      return false;
    }
    let livePrefix = prefixByApp.get(liveApp);
    if (livePrefix === undefined) {
      try {
        livePrefix = marketingVersionPrefix(aeVersionFromMacBundle(liveApp));
      } catch {
        livePrefix = null;
      }
      prefixByApp.set(liveApp, livePrefix);
    }
    return livePrefix === versionPrefix;
  };
  const outcome = await sweepSessionAppStates({
    versionPrefix,
    isLiveSessionPid,
    ...(input.preferencesDir === undefined
      ? {}
      : { preferencesDir: input.preferencesDir }),
    ...(input.run === undefined ? {} : { run: input.run }),
    ...(input.tempDir === undefined ? {} : { tempDir: input.tempDir }),
  });
  if (outcome.kind === "failed") {
    throw new Error(outcome.detail);
  }
  if (outcome.kind === "absent") {
    return [];
  }
  return outcome.removed.map(
    (id) =>
      `removed stale app-state session record ${id} ` +
      `(no live After Effects ${versionPrefix} process holds its pid) ` +
      "so the next launch cannot re-arm the crash-repair modal",
  );
}
