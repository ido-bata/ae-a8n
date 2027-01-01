/**
 * Storage-shortfall injection through the normal entry points (#696).
 *
 * The unit tests prove `ENOSPC`/`EDQUOT` become a typed
 * `StorageShortfallError` with measured free bytes. These tests prove what
 * the audit asked for beyond the conversion: a required session write
 * failing with `ENOSPC` stops the operation *before* anything is sent,
 * never retries into the same wall, keeps ownership evidence honest, and
 * leaves best-effort evidence writes (the trace) from corrupting a result
 * that already exists.
 *
 * `node:fs` and `node:fs/promises` write calls are intercepted — no real
 * disk is filled. Everything else (reads, stats, renames, removes) runs
 * for real, so the failure lands exactly where a full volume would put
 * it: inside the wrapped write boundary.
 */

import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/admission/gate.js", async (original) => ({
  ...await original<object>(), assertBuiltinHostAdmission: () => {},
}));
import type * as FsType from "node:fs";
import type * as FsPromisesType from "node:fs/promises";

const injection = vi.hoisted(() => ({
  /** When false every intercepted call passes through to the real fs. */
  armed: false,
  /** Which write target paths fail; receives the path string. */
  match: (_path: string): boolean => true,
  /** Total intercepted write attempts that threw ENOSPC. */
  failures: 0,
  /** Subset of failures aimed at session request envelopes (`inbox/`). */
  requestWrites: 0,
}));

function errnoEnospc(): NodeJS.ErrnoException {
  const error = new Error("simulated ENOSPC: no space left on device") as NodeJS.ErrnoException;
  error.code = "ENOSPC";
  error.errno = -28;
  return error;
}

/** Session request envelopes live under `<sessionRoot>/inbox/` on every OS. */
function isInboxPath(path: string): boolean {
  return /[/\\]inbox[/\\]/.test(path);
}

function failIfArmed(path: unknown): void {
  if (
    injection.armed &&
    typeof path === "string" &&
    injection.match(path)
  ) {
    injection.failures += 1;
    if (isInboxPath(path)) {
      injection.requestWrites += 1;
    }
    throw errnoEnospc();
  }
}

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof FsType>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      failIfArmed(args[0]);
      return fs.writeFileSync(...args);
    },
    appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
      failIfArmed(args[0]);
      return fs.appendFileSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => {
      failIfArmed(args[1]);
      return fs.copyFileSync(...args);
    },
  };
});

vi.mock("node:fs/promises", async importOriginal => {
  const fsp = await importOriginal<typeof FsPromisesType>();
  return {
    ...fsp,
    writeFile: (...args: Parameters<typeof fsp.writeFile>) => {
      failIfArmed(args[0]);
      return fsp.writeFile(...args);
    },
    appendFile: (...args: Parameters<typeof fsp.appendFile>) => {
      failIfArmed(args[0]);
      return fsp.appendFile(...args);
    },
    copyFile: (...args: Parameters<typeof fsp.copyFile>) => {
      failIfArmed(args[1]);
      return fsp.copyFile(...args);
    },
  };
});

import { AfterEffects } from "../../src/index.js";
import { AfterEffectsError, StorageShortfallError } from "../../src/api/errors.js";
import { recordLaunchProvenance } from "../../src/driver/hosts/launch-provenance.js";
import { openRebuiltSession, type RebuildDeps } from "../../src/api/lifecycle/rebuild.js";
import { FakeAfterEffectsTransport } from "../../src/testing/index.js";
import { applySupervisionEvent, initialSupervisionDoc } from "../../src/supervision/machine.js";
import { writeSupervisionState } from "../../src/supervision/state.js";
import type { SupervisionStateDoc } from "../../src/supervision/types.js";
import type { MacSession } from "../../src/driver/runtime/mac-session.js";

let sessionRoot: string;
let fixtureDir: string;
let transport: FakeAfterEffectsTransport;

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-enospc-"));
  fixtureDir = mkdtempSync(join(tmpdir(), "a8n-enospc-fixture-"));
  // The fake host checks the project file exists before "opening" it.
  writeFileSync(join(fixtureDir, "fixture.aep"), "fake");
  transport = new FakeAfterEffectsTransport();
  injection.armed = false;
  injection.match = () => true;
  injection.failures = 0;
  injection.requestWrites = 0;
});

afterEach(() => {
  injection.armed = false;
  rmSync(sessionRoot, { recursive: true, force: true });
  rmSync(fixtureDir, { recursive: true, force: true });
});

/** Arms ENOSPC for every write under `root` (or a narrower predicate). */
function armEnospc(predicate: (path: string) => boolean = (path) => path.startsWith(sessionRoot)): void {
  injection.match = predicate;
  injection.armed = true;
}

/** Walks the cause chain for the typed storage diagnosis. */
function findShortfall(error: unknown): StorageShortfallError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof StorageShortfallError) {
      return current;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

describe("ENOSPC on a required dispatch write", () => {
  it("fails typed before anything is sent, does not retry, and recovers once space exists", async () => {
    const ae = await AfterEffects.launch({ sessionRoot, transport });
    const projectPath = join(fixtureDir, "fixture.aep");

    const invoke = vi.spyOn(transport, "invoke");
    // Only the request-envelope write fails: earlier session bookkeeping
    // still lands, so the envelope is provably the write that stopped the
    // dispatch.
    armEnospc(isInboxPath);

    const error = await ae.openProject(projectPath).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(AfterEffectsError);
    const apiError = error as AfterEffectsError;
    expect(apiError.code).toBe("ENOSPC");
    expect(findShortfall(apiError)).not.toBeNull();
    const shortfall = findShortfall(apiError)!;
    // The diagnosis names the failing write and reports measured values —
    // payload bytes where the caller knew them, freeBytes measured or null.
    expect(shortfall.shortfall.path).toContain(sessionRoot);
    expect(shortfall.shortfall.writeBytes).not.toBeNull();
    expect(shortfall.shortfall.writeBytes!).toBeGreaterThan(0);
    // freeBytes is measured-or-null by contract; on this tmpdir volume the
    // measurement succeeds, so a number — never an estimate — is expected.
    expect(shortfall.shortfall.freeBytes).not.toBeNull();
    expect(shortfall.shortfall.freeBytes!).toBeGreaterThanOrEqual(0);
    expect(apiError.nextActions?.some((action) => action.code === "runtime.storage-shortfall")).toBe(true);

    // Nothing reached the host, and the request envelope was attempted
    // exactly once — the failure is reported, never resent into the wall.
    expect(invoke).not.toHaveBeenCalled();
    expect(injection.requestWrites).toBe(1);
    expect(injection.failures).toBeLessThan(20);

    // "Free space" is just disarming the injection: the same call then
    // succeeds, proving the suppression was the storage fault and not a
    // poisoned session.
    injection.armed = false;
    const project = await ae.openProject(projectPath);
    expect(project).toBeDefined();
    expect(invoke).toHaveBeenCalledTimes(1);
    await ae.close({ unsavedChanges: "discard" });
  });
});

describe("ENOSPC during launch", () => {
  it("relaunches at most once and never dispatches into the full volume", async () => {
    const launch = vi.spyOn(transport, "launch");
    const invoke = vi.spyOn(transport, "invoke");
    // Only the dispatch write fails: the transport's launch and the
    // session's own bookkeeping still run, so the attempt reaches the
    // readiness probe — the same shape a rebuild's relaunch takes.
    armEnospc(isInboxPath);

    const error = await AfterEffects.launch({ sessionRoot, transport }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(AfterEffectsError);
    const apiError = error as AfterEffectsError;
    expect(apiError.code).toBe("ENOSPC");
    expect(findShortfall(apiError)).not.toBeNull();

    // The host was started exactly once — the launch is not retried into
    // the same full volume — and the readiness probe never became a
    // delivered script.
    expect(launch).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
    expect(injection.requestWrites).toBe(1);
  });

  it("surfaces a typed error when a constructor-time session write fails", async () => {
    const launch = vi.spyOn(transport, "launch");
    armEnospc();

    const error = await AfterEffects.launch({ sessionRoot, transport }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    // The driver constructor stages the host script and writes the session
    // manifest before start()'s own boundary; that failure takes the same
    // public contract — AfterEffectsError naming the op, ENOSPC code, and
    // storage next-actions — not a raw fs error.
    expect(error).toBeInstanceOf(AfterEffectsError);
    const apiError = error as AfterEffectsError;
    expect(apiError.op).toBe("session.launch");
    expect(apiError.code).toBe("ENOSPC");
    expect(findShortfall(apiError)).not.toBeNull();
    expect(apiError.nextActions?.some((action) => action.code === "runtime.storage-shortfall")).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("ENOSPC during rebuild", () => {
  const T0 = Date.parse("2026-10-15T00:00:00Z");
  const OLD_PID = 1111;
  const OLD_STARTED_AT = T0 + 5_000;
  const AE_EXECUTABLE =
    "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";
  const AQUA: MacSession = { uid: 501, username: "tester", asid: 42, kind: "Aqua" };

  function processGoneDoc(): SupervisionStateDoc {
    const now = new Date("2026-11-01T00:00:00Z");
    const result = applySupervisionEvent(
      initialSupervisionDoc({ now }),
      {
        kind: "blocking-observed",
        blocking: {
          host: "process-gone",
          windows: [],
          detail: "host state: process-gone",
        },
        reason: "the After Effects process is gone",
      },
      now,
    );
    if (!result.ok) {
      throw new Error(`fixture transition refused: ${result.reason}`);
    }
    return result.doc;
  }

  function seedCrashedSession(): void {
    writeSupervisionState(sessionRoot, processGoneDoc());
    recordLaunchProvenance(sessionRoot, {
      transport: "script-invocation",
      host: {
        pid: OLD_PID,
        startedAt: OLD_STARTED_AT,
        executable: AE_EXECUTABLE,
      },
    });
  }

  function rebuildDeps(): RebuildDeps {
    return {
      processes: () => [],
      readGuiSession: () => AQUA,
      dispatcherChannelDir: fixtureDir,
      activateDispatcher: () =>
        Promise.resolve({ channelDir: fixtureDir, instance: "inst-new", aeVersion: "26.5" }),
    };
  }

  it("relaunches at most once and never dispatches into the full volume", async () => {
    seedCrashedSession();
    transport.ownedProcessValue = {
      pid: 4242,
      startedAt: T0 + 60_000,
      executable: AE_EXECUTABLE,
    };
    transport.hostPidValue = 4242;

    const launch = vi.spyOn(transport, "launch");
    const invoke = vi.spyOn(transport, "invoke");
    // Only the dispatch write fails: rebuild's own supervision/provenance
    // bookkeeping still lands, so the attempt reaches the relaunch.
    armEnospc(isInboxPath);

    const error = await openRebuiltSession({ sessionRoot, transport }, rebuildDeps()).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(AfterEffectsError);
    const apiError = error as AfterEffectsError;
    expect(apiError.code).toBe("ENOSPC");
    expect(findShortfall(apiError)).not.toBeNull();

    // One relaunch attempt, zero scripts delivered: the rebuild does not
    // retry the launch or resend the probe into the same shortfall.
    expect(launch).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
    expect(injection.requestWrites).toBe(1);
  });
});

describe("ENOSPC on the trace only", () => {
  it("keeps the operation result — trace failure is evidence loss, not outcome loss", async () => {
    const ae = await AfterEffects.launch({ sessionRoot, transport });
    const projectPath = join(fixtureDir, "fixture.aep");

    // Only trace.jsonl appends fail. Every trace write is best-effort by
    // contract: the operation's own result must survive untouched.
    armEnospc((path) => path.endsWith("trace.jsonl"));

    const project = await ae.openProject(projectPath);
    expect(project).toBeDefined();
    // The trace writes did fail — the injection was live — yet the call
    // returned its real result rather than a storage error.
    expect(injection.failures).toBeGreaterThan(0);

    injection.armed = false;
    await ae.close({ unsavedChanges: "discard" });
  });
});
