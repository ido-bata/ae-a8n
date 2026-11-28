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
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { errorMessage } from "../../errors.js";
import { darwinAppPath } from "../../driver/host-terminate.js";
import { aeVersionFromMacBundle } from "../../driver/dispatcher-transport.js";

/** The preference domain `appstatemanager` writes `AppStates` into. */
export const AE_APP_STATE_DOMAIN = "com.Adobe.After Effects";

export type AppStateScrubOutcome =
  /** Matching entries were removed and the domain re-imported. */
  | { readonly kind: "scrubbed"; readonly removed: readonly string[] }
  /** No domain, no `AppStates`, or nothing matched the dead pid. */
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
    const removed = selectSessionAppStateIds(
      root["AppStates"],
      input.pid,
      input.versionPrefix ?? null,
    );
    if (removed.length === 0) {
      return { kind: "absent" };
    }
    const appStates = root["AppStates"] as Record<string, unknown>;
    for (const id of removed) {
      delete appStates[id];
    }
    writeFileSync(updatedJson, `${JSON.stringify(document)}\n`, "utf-8");
    await run("plutil", ["-convert", "xml1", "-o", updatedPlist, updatedJson]);
    await run("defaults", ["import", domain, updatedPlist]);
    return { kind: "scrubbed", removed };
  } catch (error) {
    return { kind: "failed", detail: errorMessage(error) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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
