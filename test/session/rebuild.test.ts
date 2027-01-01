/**
 * Verified session rebuild after owned AE crash (#286,
 * specs/gui-supervision.md US5).
 *
 * Every test runs against fakes: the supervision document, the
 * launch-provenance record, the process census, the GUI-session reader,
 * and — for the relaunch itself — the in-repo fake After Effects
 * transport driven through the real `openAfterEffects` path. Nothing here
 * touches a real After Effects; real-host verification is a separate gate.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/admission/gate.js", async (original) => ({
  ...await original<object>(), assertBuiltinHostAdmission: () => {},
}));

import { openRebuiltSession, type RebuildDeps } from "../../src/api/lifecycle/rebuild.js";
import { AfterEffectsError } from "../../src/api/errors.js";
import { recordLaunchProvenance, type LaunchProvenance } from "../../src/driver/hosts/launch-provenance.js";
import { verifyRebuildHost } from "../../src/driver/runtime/session-rebuild.js";
import type { HostProcess } from "../../src/driver/hosts/host-processes.js";
import type { MacSession } from "../../src/driver/runtime/mac-session.js";
import { FakeAfterEffectsTransport } from "../../src/testing/index.js";
import { acquireMonitorLease } from "../../src/supervision/lease.js";
import {
  applySupervisionEvent,
  initialSupervisionDoc,
} from "../../src/supervision/machine.js";
import { readSupervisionState, writeSupervisionState } from "../../src/supervision/state.js";
import type {
  PendingRequest,
  SupervisionStateDoc,
} from "../../src/supervision/types.js";

const T0 = Date.parse("2026-10-15T00:00:00Z");
const OLD_PID = 1111;
const OLD_STARTED_AT = T0 + 5_000;
const AE_EXECUTABLE = "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";
const NEW_PID = 4242;
const NEW_STARTED_AT = T0 + 60_000;

const AQUA: MacSession = { uid: 501, username: "tester", asid: 42, kind: "Aqua" };

let sessionRoot: string;
let channelDir: string;

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-rebuild-"));
  // Rebuild re-staging (#313) reads the default dispatcher channel's
  // provenance; point it at a temp dir so the real per-user channel can
  // never leak into these tests.
  channelDir = mkdtempSync(join(tmpdir(), "a8n-rebuild-channel-"));
});

afterEach(() => {
  rmSync(sessionRoot, { recursive: true, force: true });
  rmSync(channelDir, { recursive: true, force: true });
});

function processGoneDoc(pending: readonly PendingRequest[] = []): SupervisionStateDoc {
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
      pendingRequests: pending,
      reason: "the After Effects process is gone",
    },
    now,
  );
  if (!result.ok) {
    throw new Error(`fixture transition refused: ${result.reason}`);
  }
  return result.doc;
}

function seedCrashedSession(options: {
  readonly pending?: readonly PendingRequest[];
  readonly provenance?: boolean;
  readonly identity?: string;
} = {}): void {
  writeSupervisionState(sessionRoot, processGoneDoc(options.pending ?? []));
  if (options.provenance !== false) {
    recordLaunchProvenance(sessionRoot, {
      transport: "script-invocation",
      host: {
        pid: OLD_PID,
        startedAt: OLD_STARTED_AT,
        executable: AE_EXECUTABLE,
        ...(options.identity === undefined ? {} : { identity: options.identity }),
      },
    });
  }
}

function fakeTransport(): FakeAfterEffectsTransport {
  const transport = new FakeAfterEffectsTransport();
  transport.ownedProcessValue = {
    pid: NEW_PID,
    startedAt: NEW_STARTED_AT,
    executable: AE_EXECUTABLE,
  };
  transport.hostPidValue = NEW_PID;
  return transport;
}

function deps(overrides: Partial<RebuildDeps> = {}): RebuildDeps {
  return {
    // The census sees no After Effects at all: the recorded pid is gone
    // and no sibling instance exists to be confused with the rebuild.
    processes: () => [],
    readGuiSession: () => AQUA,
    dispatcherChannelDir: channelDir,
    // The #466 host-state scrub is darwin-only in production; these tests
    // run on macOS hosts with a real AE install, so the default would
    // exec `defaults` against the user's real domain. Neutralise it here;
    // the scrub's own tests inject their own fake.
    scrubSessionAppStates: () => Promise.resolve([]),
    ...overrides,
  };
}

function pendingRequest(id: string, state: PendingRequest["state"] = "in-flight"): PendingRequest {
  return { id, method: "project.open", since: "2026-11-01T00:00:00Z", state };
}

function writeResult(id: string, resultId = id): void {
  const outbox = join(sessionRoot, "outbox");
  mkdirSync(outbox, { recursive: true });
  writeFileSync(
    join(outbox, `${id}.result.json`),
    JSON.stringify({ v: 1, id: resultId, ok: true, durationMs: 3, result: null }),
    "utf-8",
  );
}

async function expectRebuildRefusal(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AfterEffectsError);
    expect((error as Error).message).toMatch(pattern);
    return;
  }
  throw new Error(`expected the rebuild to refuse with ${pattern}`);
}

function readDoc(): SupervisionStateDoc {
  const read = readSupervisionState(sessionRoot);
  if (read.kind !== "state") {
    throw new Error(`expected supervision state, got ${read.kind}`);
  }
  return read.doc;
}

/**
 * `recordLaunchProvenance` stamps `process.platform`, so a test that pins
 * `deps.platform` to a different OS must rewrite the record by hand —
 * rebuild refuses when the two disagree.
 */
function pinProvenancePlatform(platform: string): void {
  const path = join(sessionRoot, "launch-provenance.json");
  const recorded = JSON.parse(readFileSync(path, "utf-8")) as {
    host: { platform: string };
  };
  recorded.host.platform = platform;
  writeFileSync(path, `${JSON.stringify(recorded, null, 2)}\n`, "utf-8");
}

describe("openRebuiltSession", () => {
  it("rebuilds an owned crashed session: verify → relaunch → ownership re-proven → resumed", async () => {
    seedCrashedSession();
    const transport = fakeTransport();

    const rebuilt = await openRebuiltSession({ sessionRoot, transport }, deps());

    expect(rebuilt.rebuild.previousPid).toBe(OLD_PID);
    expect(rebuilt.rebuild.pid).toBe(NEW_PID);
    expect(rebuilt.rebuild.phase).toBe("resumed");
    expect(transport.launched).toBe(true);

    // Fresh provenance replaced the stale record: the new owned process.
    const provenance = JSON.parse(
      readFileSync(join(sessionRoot, "launch-provenance.json"), "utf-8"),
    ) as { host: { pid: number } };
    expect(provenance.host.pid).toBe(NEW_PID);

    // The durable document records the whole recovery.
    const doc = readDoc();
    expect(doc.phase).toBe("resumed");
    const transitions = doc.history.map((entry) => `${entry.from}→${entry.to}`);
    expect(transitions).toContain("blocked→recovering");
    expect(transitions).toContain("recovering→resumed");
    const reasons = doc.history.map((entry) => entry.reason).join("\n");
    expect(reasons).toContain("verified rebuild");
  });

  it("reconciles pending requests: recorded result resolves, the rest stay UNKNOWN and are never resent", async () => {
    seedCrashedSession({
      pending: [
        pendingRequest("req-done"),
        pendingRequest("req-lost", "timed-out"),
        pendingRequest("req-mismatch", "timed-out"),
      ],
    });
    writeResult("req-done");
    writeResult("req-mismatch", "foreign");
    const transport = fakeTransport();

    const rebuilt = await openRebuiltSession({ sessionRoot, transport }, deps());

    expect(rebuilt.rebuild.pendingResolved).toBe(1);
    expect(rebuilt.rebuild.pendingUnknown).toBe(2);

    const doc = readDoc();
    expect(doc.pendingRequests).toMatchObject([
      { id: "req-lost", state: "unknown" },
      { id: "req-mismatch", state: "unknown" },
    ]);
    expect(doc.evidence.join("\n")).toContain("req-done");
    expect(doc.evidence.join("\n")).toContain("never resent");
  });

  it("refuses an attached session: no provenance, nothing is launched", async () => {
    // Supervision proved process-gone, but no launch provenance exists —
    // the shape an attached or unknown session leaves behind.
    writeSupervisionState(sessionRoot, processGoneDoc());
    const transport = fakeTransport();

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /never proved it owned|no launch provenance/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses when supervision never proved process loss", async () => {
    seedCrashedSession();
    // Overwrite with a running document: no proven loss, no rebuild.
    writeSupervisionState(sessionRoot, initialSupervisionDoc({ now: new Date() }));
    const transport = fakeTransport();

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /requires proven process loss/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses a quarantined session: a human must resolve it first", async () => {
    const now = new Date("2026-11-01T00:00:00Z");
    const quarantined = applySupervisionEvent(
      processGoneDoc(),
      { kind: "quarantine", reason: "unclassifiable blocking window" },
      now,
    );
    if (!quarantined.ok) {
      throw new Error("fixture refused");
    }
    writeSupervisionState(sessionRoot, quarantined.doc);
    recordLaunchProvenance(sessionRoot, {
      transport: "script-invocation",
      host: { pid: OLD_PID, startedAt: OLD_STARTED_AT, executable: AE_EXECUTABLE },
    });
    const transport = fakeTransport();

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /quarantined/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses while a live monitor still observes the dead host", async () => {
    seedCrashedSession();
    const lease = acquireMonitorLease(sessionRoot, {
      ownerId: "ae-a8n-detached-supervisor",
      pid: process.pid,
    });
    expect(lease.ok).toBe(true);
    const transport = fakeTransport();

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /monitor lease is held/i,
    );
    expect(transport.launched).toBe(false);
    if (lease.ok) {
      lease.lease.release();
    }
  });

  it("refuses when the recorded process is still running (stale process-gone)", async () => {
    // The creation identity lets Windows `sameProcess` recognise the
    // recorded process; without it the census entry would only count as
    // "another instance" — still a refusal, but a different reason.
    seedCrashedSession({ identity: "creation-identity-1" });
    const transport = fakeTransport();
    const stillAlive: HostProcess[] = [
      {
        pid: OLD_PID,
        startedAt: OLD_STARTED_AT,
        executable: AE_EXECUTABLE,
        identity: "creation-identity-1",
      },
    ];

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps({ processes: () => stillAlive })),
      /still running/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses on a reused pid when the record has no start time", async () => {
    // A provenance document without startedAt cannot tell the original
    // process from a recycled pid: presence is ambiguity, never proof.
    writeSupervisionState(sessionRoot, processGoneDoc());
    writeFileSync(
      join(sessionRoot, "launch-provenance.json"),
      JSON.stringify({
        schema: "a8n.launch-provenance/v1",
        recordedAt: new Date().toISOString(),
        a8nVersion: "0.0.0-test",
        transport: "script-invocation",
        host: {
          pid: OLD_PID,
          startedAt: null,
          identity: null,
          executable: AE_EXECUTABLE,
          platform: process.platform,
        },
      }),
      "utf-8",
    );
    const transport = fakeTransport();
    const reusedPid: HostProcess[] = [
      { pid: OLD_PID, startedAt: T0 + 999_999, executable: "/unrelated/tool" },
    ];

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps({ processes: () => reusedPid })),
      /reused pid|cannot be told apart/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses when another instance of the install is running (ambiguous)", async () => {
    seedCrashedSession();
    const transport = fakeTransport();
    // A different pid running the same install: the crashed AE is gone,
    // but a rebuild could not prove which instance would answer.
    const sibling: HostProcess[] = [
      { pid: 2222, startedAt: T0 + 30_000, executable: AE_EXECUTABLE },
    ];

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps({ processes: () => sibling })),
      /other instance/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses when the process census cannot be read", async () => {
    seedCrashedSession();
    const transport = fakeTransport();

    await expectRebuildRefusal(
      openRebuiltSession(
        { sessionRoot, transport },
        deps({
          processes: () => {
            throw new Error("ps exploded");
          },
        }),
      ),
      /process list could not be read/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("refuses on corrupt provenance rather than treating it as absent", async () => {
    writeSupervisionState(sessionRoot, processGoneDoc());
    writeFileSync(join(sessionRoot, "launch-provenance.json"), "not json{", "utf-8");
    const transport = fakeTransport();

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /provenance is unusable/i,
    );
    expect(transport.launched).toBe(false);
  });

  it("fails closed when the rebuilt host cannot be proven owned — nothing is quit", async () => {
    seedCrashedSession();
    const transport = fakeTransport();
    // The relaunch answers but ownership comes back attached: the instance
    // may hold someone else's unsaved work, so it is left running.
    transport.ownershipKind = "attached";

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /could not be proven owned/i,
    );

    expect(transport.closed).toBe(false);
    const doc = readDoc();
    expect(doc.phase).toBe("needs-human");
    expect(doc.history.map((entry) => entry.to)).toContain("needs-human");
  });

  it("records recovery-failed when the relaunch itself fails", async () => {
    seedCrashedSession();
    const transport = fakeTransport();
    // A launch that never becomes usable: the driver probe cannot run.
    transport.launch = () => Promise.reject(new Error("cannot start After Effects"));

    await expectRebuildRefusal(
      openRebuiltSession({ sessionRoot, transport }, deps()),
      /./,
    );

    const doc = readDoc();
    // The recovery action was recorded as attempted and failed — the audit
    // trail shows the rebuild, not just its absence.
    const reasons = doc.history.map((entry) => entry.reason).join("\n");
    expect(reasons).toContain("verified rebuild");
    expect(reasons).toContain("rebuild failed");
    expect(["blocked", "needs-human"]).toContain(doc.phase);
  });

  it("scrubs the crashed session's AppStates record before relaunching on macOS (#466)", async () => {
    seedCrashedSession();
    pinProvenancePlatform("darwin");
    const transport = fakeTransport();
    const scrubbed: { pid: number; executable: string }[] = [];

    const rebuilt = await openRebuiltSession(
      { sessionRoot, transport },
      deps({
        platform: "darwin",
        scrubSessionAppStates: (input) => {
          scrubbed.push(input);
          return Promise.resolve([
            `removed stale app-state session record deadbeef-0000 (pid ${input.pid}) ` +
              "so the next launch cannot re-arm the crash-repair modal",
          ]);
        },
      }),
    );

    expect(rebuilt.rebuild.phase).toBe("resumed");
    // The dead session's own identity — pid and executable — is what the
    // scrub matches on; the rebuilt pid must never be scrubbed.
    expect(scrubbed).toEqual([
      { pid: OLD_PID, executable: AE_EXECUTABLE },
    ]);
    expect(readDoc().evidence.join("\n")).toContain(
      "removed stale app-state session record deadbeef-0000",
    );
  });

  it("records a scrub failure as evidence without failing the rebuild (#466)", async () => {
    seedCrashedSession();
    pinProvenancePlatform("darwin");
    const transport = fakeTransport();

    const rebuilt = await openRebuiltSession(
      { sessionRoot, transport },
      deps({
        platform: "darwin",
        scrubSessionAppStates: () =>
          Promise.reject(new Error("defaults exploded")),
      }),
    );

    // The host is already proven gone; a registry the scrub cannot write
    // is evidence, never a rebuild failure.
    expect(rebuilt.rebuild.phase).toBe("resumed");
    expect(readDoc().evidence.join("\n")).toContain(
      "app-state scrub failed: defaults exploded",
    );
  });

  it("never scrubs the app-state registry off-macOS (#466)", async () => {
    seedCrashedSession();
    pinProvenancePlatform("linux");
    const transport = fakeTransport();
    let scrubCalls = 0;

    const rebuilt = await openRebuiltSession(
      { sessionRoot, transport },
      deps({
        platform: "linux",
        scrubSessionAppStates: () => {
          scrubCalls += 1;
          return Promise.resolve([]);
        },
      }),
    );

    expect(rebuilt.rebuild.phase).toBe("resumed");
    expect(scrubCalls).toBe(0);
  });
});

describe("verifyRebuildHost on Windows scopes the census by install (#323)", () => {
  const WIN_EXE = "D:\\4_apps\\adobe\\Adobe After Effects 2026\\Support Files\\AfterFX.exe";
  const WIN_EXE_2027 = "C:\\Program Files\\Adobe\\Adobe After Effects 2027\\Support Files\\AfterFX.exe";
  const provenance: LaunchProvenance = {
    schema: "a8n.launch-provenance/v1",
    recordedAt: "2026-11-01T00:00:00.000Z",
    a8nVersion: "0.0.0-test",
    transport: "script-invocation",
    phase: "ready",
    host: {
      pid: OLD_PID,
      startedAt: OLD_STARTED_AT,
      identity: "2026-10-15T00:00:05.0000000Z",
      executable: WIN_EXE,
      platform: "win32",
    },
  };
  const win = (pid: number, executable: string): HostProcess => ({
    pid,
    startedAt: T0 + 30_000,
    executable,
    identity: `id-${pid}`,
  });
  const check = (processes: readonly HostProcess[]) =>
    verifyRebuildHost({ platform: "win32", provenance, processes, sessionUid: 0 });

  it("does not count another version's AfterFX.exe as a sibling instance", () => {
    const verdict = check([win(46800, WIN_EXE_2027)]);
    expect(verdict.ok).toBe(true);
  });

  it("still refuses on a second instance of the SAME install", () => {
    const verdict = check([win(2222, WIN_EXE)]);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toMatch(/other instance/i);
    }
  });

  it("still refuses on an AfterFX.exe whose image path is unreadable", () => {
    const verdict = check([win(77, "")]);
    expect(verdict.ok).toBe(false);
  });
});
