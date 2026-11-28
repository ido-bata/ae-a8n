/**
 * `app-state-registry` — the macOS `AppStates` scrub behind the
 * BirthPrefs re-arm fix (#466).
 *
 * Every test runs against an injected `run`: no `defaults`, no `plutil`,
 * no real `~/Library/Preferences`. The fixture documents mirror the
 * observed `com.Adobe.After Effects` domain shape — `AppStates` entries
 * keyed by Dunamis session GUID with `ProcessID`, `AppState` and an
 * `OriginalMetadata` JSON string carrying `source.version`.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AE_APP_STATE_DOMAIN,
  marketingVersionPrefix,
  scrubSessionAppStates,
  selectSessionAppStateIds,
  type RegistryCommand,
} from "../src/platform/darwin/app-state-registry.js";

let workDir: string;
let preferencesDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "a8n-appstate-test-"));
  preferencesDir = join(workDir, "prefs");
  // The plist file's presence is the domain-exists check; contents are
  // irrelevant because `run` is fake.
  mkdirSync(preferencesDir, { recursive: true });
  writeFileSync(join(preferencesDir, `${AE_APP_STATE_DOMAIN}.plist`), "plist");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function appStateEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    AppState: 1000,
    AppStateDunamisSessionID: "session-guid",
    MetadataVersion: 6,
    OriginalMetadata:
      '{"event.build":"release","event.dts_start":"2026-11-29T05:15:34.088+0900","source.version":"27.0.0.78"}',
    ProcessID: 4242,
    SessionDuration: 1024,
    ...overrides,
  };
}

function fixture(appStates: Record<string, unknown>): Record<string, unknown> {
  return { AppStates: appStates, ForceQuitOccured: false };
}

/**
 * A `run` that answers the four-command export→json→xml1→import dance
 * without touching the OS: `export` plants a file, the json `plutil`
 * step writes the fixture, the xml1 step passes the filtered JSON
 * through, and `import` captures the document that would be written.
 */
function fakeRun(
  document: unknown,
  calls: string[],
  imported: { doc?: unknown },
  options: { failOn?: string } = {},
): RegistryCommand {
  return (file, args) => {
    const line = `${file} ${args.join(" ")}`;
    calls.push(line);
    if (options.failOn !== undefined && line.startsWith(options.failOn)) {
      return Promise.reject(new Error(`injected failure: ${line}`));
    }
    if (file === "defaults" && args[0] === "export") {
      writeFileSync(args[2] as string, "plist-bytes");
      return Promise.resolve("");
    }
    if (file === "plutil" && args[1] === "json") {
      const out = args[args.indexOf("-o") + 1] as string;
      writeFileSync(out, JSON.stringify(document));
      return Promise.resolve("");
    }
    if (file === "plutil" && args[1] === "xml1") {
      const out = args[args.indexOf("-o") + 1] as string;
      const input = args[args.length - 1] as string;
      writeFileSync(out, readFileSync(input, "utf-8"));
      return Promise.resolve("");
    }
    if (file === "defaults" && args[0] === "import") {
      const path = args[args.length - 1] as string;
      imported.doc = JSON.parse(readFileSync(path, "utf-8"));
      return Promise.resolve("");
    }
    return Promise.reject(new Error(`unexpected command: ${line}`));
  };
}

describe("marketingVersionPrefix", () => {
  it("reduces bundle and metadata versions to major.minor", () => {
    expect(marketingVersionPrefix("27.0")).toBe("27.0");
    expect(marketingVersionPrefix("27.0x78")).toBe("27.0");
    expect(marketingVersionPrefix("26.5.3")).toBe("26.5");
    expect(marketingVersionPrefix(" 26.5.3 ")).toBe("26.5");
  });

  it("returns null when no major.minor shape exists", () => {
    expect(marketingVersionPrefix("2027")).toBeNull();
    expect(marketingVersionPrefix("")).toBeNull();
    expect(marketingVersionPrefix("unknown")).toBeNull();
  });
});

describe("selectSessionAppStateIds", () => {
  it("selects entries whose ProcessID and source.version match", () => {
    const states = {
      "guid-ours": appStateEntry({ ProcessID: 4242 }),
      "guid-other-pid": appStateEntry({
        ProcessID: 9999,
        AppStateDunamisSessionID: "guid-other-pid",
      }),
      "guid-other-version": appStateEntry({
        ProcessID: 4242,
        OriginalMetadata:
          '{"event.build":"release","event.dts_start":"2026-11-29T05:05:06.529+0900","source.version":"26.5.3.9"}',
        AppStateDunamisSessionID: "guid-other-version",
      }),
    };
    expect(selectSessionAppStateIds(states, 4242, "27.0")).toEqual(["guid-ours"]);
    expect(selectSessionAppStateIds(states, 4242, null)).toEqual([
      "guid-other-version",
      "guid-ours",
    ]);
    expect(selectSessionAppStateIds(states, 7777, "27.0")).toEqual([]);
    expect(selectSessionAppStateIds(null, 4242, "27.0")).toEqual([]);
    expect(selectSessionAppStateIds("junk", 4242, "27.0")).toEqual([]);
  });
});

describe("scrubSessionAppStates", () => {
  // Built per call: `workDir`/`preferencesDir` only exist after
  // beforeEach, and a describe-body const would capture them while still
  // undefined — silently falling back to the real home directory.
  const base = () => ({
    pid: 4242,
    versionPrefix: "27.0",
    preferencesDir,
    tempDir: workDir,
  });

  it("removes only the dead session's entries and re-imports the domain", async () => {
    const calls: string[] = [];
    const imported: { doc?: unknown } = {};
    const document = fixture({
      "guid-ours": appStateEntry({ ProcessID: 4242 }),
      "guid-foreign-2026": appStateEntry({
        ProcessID: 77513,
        OriginalMetadata:
          '{"event.build":"release","event.dts_start":"2026-11-29T05:05:06.529+0900","source.version":"26.5.3.9"}',
        AppStateDunamisSessionID: "guid-foreign-2026",
      }),
      "guid-other-pid": appStateEntry({
        ProcessID: 9999,
        AppStateDunamisSessionID: "guid-other-pid",
      }),
    });
    const outcome = await scrubSessionAppStates({
      ...base(),
      run: fakeRun(document, calls, imported),
    });

    expect(outcome).toEqual({ kind: "scrubbed", removed: ["guid-ours"] });
    const appStates = (imported.doc as Record<string, unknown>)["AppStates"] as Record<
      string,
      unknown
    >;
    expect(Object.keys(appStates).sort()).toEqual(["guid-foreign-2026", "guid-other-pid"]);
    // ForceQuitOccured and every non-AppStates key survive untouched.
    expect((imported.doc as Record<string, unknown>)["ForceQuitOccured"]).toBe(false);
    // The full dance ran: export → json → xml1 → import.
    expect(calls.some((c) => c.startsWith("defaults export"))).toBe(true);
    expect(calls.some((c) => c.startsWith("defaults import"))).toBe(true);
  });

  it("answers absent without running a command when the domain plist is missing", async () => {
    const emptyPrefs = join(workDir, "empty-prefs");
    const calls: string[] = [];
    const outcome = await scrubSessionAppStates({
      ...base(),
      preferencesDir: emptyPrefs,
      run: fakeRun(fixture({}), calls, {}),
    });
    expect(outcome).toEqual({ kind: "absent" });
    expect(calls).toEqual([]);
  });

  it("answers absent when nothing matches — no import is written", async () => {
    const calls: string[] = [];
    const imported: { doc?: unknown } = {};
    const document = fixture({
      "guid-foreign": appStateEntry({
        ProcessID: 77513,
        OriginalMetadata:
          '{"event.build":"release","event.dts_start":"2026-11-29T05:05:06.529+0900","source.version":"26.5.3.9"}',
      }),
    });
    const outcome = await scrubSessionAppStates({
      ...base(),
      run: fakeRun(document, calls, imported),
    });
    expect(outcome).toEqual({ kind: "absent" });
    expect(calls.some((c) => c.startsWith("defaults import"))).toBe(false);
    expect(imported.doc).toBeUndefined();
  });

  it("answers absent when the domain has no AppStates key", async () => {
    const calls: string[] = [];
    const outcome = await scrubSessionAppStates({
      ...base(),
      run: fakeRun({ SomethingElse: true }, calls, {}),
    });
    expect(outcome).toEqual({ kind: "absent" });
  });

  it("reports failed — never throws — when the export cannot run", async () => {
    const calls: string[] = [];
    const outcome = await scrubSessionAppStates({
      ...base(),
      run: fakeRun(fixture({}), calls, {}, { failOn: "defaults export" }),
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.detail).toContain("injected failure");
    }
  });
});
