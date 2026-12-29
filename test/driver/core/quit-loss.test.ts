/**
 * Quit-loss contract (#686), replaying the run6/run7 ordering without a
 * real host: `app.quit` is dispatched, the host exits before acking, and
 * the recovery quarantines because no process this run started can be
 * tied to it. The failure must stay fail-closed — never `quit: true` —
 * but carry structured evidence separating "quit probably landed" from
 * an unexplained quarantine: `quitLoss = { requestId, delivery:
 * "unknown", target: "gone" }` on the error, the `session.quit` /
 * `session.close` / `session.recover` trace rows.
 *
 * `target: "gone"` is claimed only when `hostState()` proves the owned
 * process absent by pid *and* start time. Ambiguous disappearance —
 * census unreadable, the process still alive, or a non-quit request —
 * keeps the plain quarantine with no quit-loss annotation.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AeDriver, HostQuarantinedError } from "../../../src/driver/core.js";
import type { HostRecovery, RecoveryOutcome } from "../../../src/driver/recover/recovery.js";
import { TraceRecorder, type TraceEvent } from "../../../src/trace.js";
import { FakeAfterEffectsTransport } from "../../../src/testing/fake-transport.js";
import type { HostState } from "../../../src/driver/transport.js";

let sessionRoot: string;
let traceFile: string;
let events: TraceEvent[];

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-quitloss-"));
  traceFile = join(sessionRoot, "trace.jsonl");
  events = [];
});

afterEach(() => {
  rmSync(sessionRoot, { recursive: true, force: true });
});

function readTrace(): TraceEvent[] {
  return readFileSync(traceFile, "utf-8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as TraceEvent);
}

/**
 * The next `invoke` never settles — the ack-loss shape — and flips
 * `hostStateKind` to model the host exiting (or not) before the answer.
 * Invoke counting is anchored on `driver.start()`: the readiness probe is
 * the only invoke before the call under test.
 */
class AckLossTransport extends FakeAfterEffectsTransport {
  #hangNext = false;
  #goneOnHang: HostState = "gone";

  hangNextInvoke(state: HostState): void {
    this.#hangNext = true;
    this.#goneOnHang = state;
  }

  override invoke(entryScriptPath: string): Promise<void> {
    if (this.#hangNext) {
      this.#hangNext = false;
      this.hostStateKind = this.#goneOnHang;
      return new Promise<void>(() => {});
    }
    return super.invoke(entryScriptPath);
  }
}

/** The run6/run7 recovery answer verbatim in shape: pid untraceable → A8N-AE-004. */
const GONE_RECOVERY: HostRecovery = {
  attempt: (context) =>
    Promise.resolve<RecoveryOutcome>({
      recovered: false,
      outcome: "refused",
      code: "A8N-AE-004",
      evidence:
        `no After Effects process this run started could be tied to it: ` +
        `${context.method} (${context.requestId}) timed out and no host process was found`,
    }),
};

function makeDriver(
  transport: AckLossTransport,
  recovery: HostRecovery | undefined,
): AeDriver {
  const trace = new TraceRecorder({ file: traceFile });
  trace.subscribe((event) => events.push(event));
  return new AeDriver({
    transport,
    sessionRoot,
    trace,
    // Budgets sit far above Windows pre-send jitter (~100s of ms under
    // CI load, #684): the hung invoke must be dispatched before the
    // budget expires or the test observes ScriptNotSentError instead of
    // the quit-loss path it exists to pin.
    defaultTimeoutMs: 800,
    quitTimeoutMs: 800,
    recoveryGraceMs: 1_500,
    ...(recovery === undefined ? {} : { recovery }),
  });
}

describe("quit-loss evidence (#686)", () => {
  it("control: a normal quit still reports quit:true", async () => {
    const transport = new AckLossTransport();
    const driver = makeDriver(transport, GONE_RECOVERY);
    await driver.start();

    const result = await driver.stop({ unsavedChanges: "discard" });

    expect(result.quit).toBe(true);
    expect(result.ownership.kind).toBe("owned");
  });

  it("ack lost + verified gone: quarantine carries structured quitLoss", async () => {
    const transport = new AckLossTransport();
    const driver = makeDriver(transport, GONE_RECOVERY);
    await driver.start();
    // app.quit is the next invoke; the host exits before acking.
    transport.hangNextInvoke("gone");

    const error = await driver.stop({ unsavedChanges: "discard" }).then(
      () => {
        throw new Error("expected the close to fail closed");
      },
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(HostQuarantinedError);
    const quitLoss = (error as HostQuarantinedError).quitLoss;
    expect(quitLoss).toBeDefined();
    expect(quitLoss?.delivery).toBe("unknown");
    expect(quitLoss?.target).toBe("gone");

    // The quitLoss requestId is the app.quit request's own id — the same
    // id the session.quit trace row carries, so caller and trace join.
    const trace = readTrace();
    const quitRow = trace.find((event) => event.op === "session.quit");
    expect(quitRow?.requestId).toBe(quitLoss?.requestId);
    const recoverRow = trace.find((event) => event.op === "session.recover");
    expect((recoverRow?.result as Record<string, unknown> | undefined)?.["quitLoss"]).toEqual(
      quitLoss,
    );
    const closeRow = trace.find((event) => event.op === "session.close");
    expect(
      (closeRow?.error as Record<string, unknown> | undefined)?.["quitLoss"],
    ).toEqual(quitLoss);
  });

  it("unrelated disappearance: a non-quit timeout quarantines without quitLoss", async () => {
    const transport = new AckLossTransport();
    const driver = makeDriver(transport, GONE_RECOVERY);
    await driver.start();
    transport.hangNextInvoke("gone");

    const error = await driver.call("project.info").then(
      () => {
        throw new Error("expected a failure");
      },
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(HostQuarantinedError);
    expect((error as HostQuarantinedError).quitLoss).toBeUndefined();
  });

  it("ambiguous disappearance: unreadable census keeps the plain quarantine", async () => {
    const transport = new AckLossTransport();
    const driver = makeDriver(transport, GONE_RECOVERY);
    await driver.start();
    // The host may be gone, but the census cannot prove it — "unknown"
    // must not be upgraded to a target-gone claim.
    transport.hangNextInvoke("unknown");

    const error = await driver.stop({ unsavedChanges: "discard" }).then(
      () => {
        throw new Error("expected the close to fail closed");
      },
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(HostQuarantinedError);
    expect((error as HostQuarantinedError).quitLoss).toBeUndefined();
  });

  it("still-alive host: no quitLoss is claimed", async () => {
    const transport = new AckLossTransport();
    const driver = makeDriver(transport, GONE_RECOVERY);
    await driver.start();
    transport.hangNextInvoke("alive");

    const error = await driver.stop({ unsavedChanges: "discard" }).then(
      () => {
        throw new Error("expected the close to fail closed");
      },
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(HostQuarantinedError);
    expect((error as HostQuarantinedError).quitLoss).toBeUndefined();
  });
});
