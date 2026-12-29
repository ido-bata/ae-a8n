/**
 * Same-generation timed-out gate (#693): a request whose caller deadline
 * expired may still be executing inside After Effects — the engine runs
 * one script at a time, so dispatching anything else (read, mutation or
 * quit) into that window risks the second-script contention. Every later
 * call waits — inside its own deadline — for the outbox to prove the late
 * outcome; while it stays unproven the call is refused unsent with
 * `TimedOutRequestHoldError`. The timed-out request itself is never
 * resent, and a landed late result lifts the gate without host contact.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AfterEffects, AfterEffectsError, type Project } from "../../../src/api/index.js";
import {
  AeDriver,
  TimeoutError,
  TimedOutRequestHoldError,
} from "../../../src/driver/core.js";
import type { ResultEnvelope } from "../../../src/protocol/envelope.js";
import { TraceRecorder } from "../../../src/trace.js";
import { FakeAfterEffectsTransport } from "../../../src/testing/fake-transport.js";

let sessionRoot: string;
let transport: HangNextInvokeTransport;

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-timed-out-hold-"));
  transport = new HangNextInvokeTransport();
});

afterEach(() => {
  rmSync(sessionRoot, { recursive: true, force: true });
});

function makeDriver(): AeDriver {
  return new AeDriver({
    transport,
    sessionRoot,
    quitTimeoutMs: 300,
    trace: new TraceRecorder({ file: join(sessionRoot, "trace.jsonl") }),
  });
}

/**
 * The fake host stands in for "the script is still running": the armed
 * invoke never resolves on its own. `releaseHung` lets it finish the way
 * a late host completion would — the real entry script runs and writes
 * its result file — so the outbox gains honest evidence, not a fixture
 * shortcut.
 */
class HangNextInvokeTransport extends FakeAfterEffectsTransport {
  /** Request ids the host was asked to run, in dispatch order. */
  readonly sends: string[] = [];
  #hangArmed = false;
  #resultWhileHung: ResultEnvelope | undefined;
  #release: (() => void) | null = null;

  armHang(resultWhileHung?: ResultEnvelope): void {
    this.#hangArmed = true;
    this.#resultWhileHung = resultWhileHung;
  }

  override invoke(entryScriptPath: string): Promise<void> {
    const id = basename(entryScriptPath).replace(/\.entry\.jsx$/, "");
    this.sends.push(id);
    if (this.#hangArmed) {
      this.#hangArmed = false;
      const completion = new Promise<void>((resolve) => {
        this.#release = () => {
          this.#release = null;
          super.invoke(entryScriptPath).then(resolve, resolve);
        };
      });
      if (this.#resultWhileHung !== undefined) {
        writeResult(id, this.#resultWhileHung);
        this.#resultWhileHung = undefined;
        return Promise.resolve();
      }
      return completion;
    }
    return super.invoke(entryScriptPath);
  }

  /** Let the hung script finish, as a late host completion would. */
  releaseHung(): void {
    this.#release?.();
  }
}

const APPLY_EFFECT = {
  comp: "Main",
  layer: "Solid 1",
  effect: "ADBE Fake Gaussian Blur",
};

const FOREIGN_RESULTS = [
  { v: 1, id: "foreign", ok: true, durationMs: 1, result: { foreign: true } },
  { v: 1, id: "foreign", ok: false, durationMs: 1, error: { name: "Error", message: "foreign failure" } },
] as const satisfies readonly ResultEnvelope[];

function writeResult(id: string, result: ResultEnvelope): void {
  writeFileSync(join(sessionRoot, "outbox", `${id}.result.json`), JSON.stringify(result));
}

function launchFake(): Promise<AfterEffects> {
  // These tests assert dispatch ordering, not latency. Allow for filesystem staging.
  return AfterEffects.launch({ transport, sessionRoot, timeoutMs: 1_000, quitTimeoutMs: 250 });
}

async function expectFollowupsHeld(ae: AfterEffects, project: Project, id: string): Promise<void> {
  const sends = transport.sends.slice();
  for (const attempt of [
    () => project.info(),
    () => project.createComp({ name: "Held", width: 640, height: 480, duration: 1, frameRate: 24 }),
    () => ae.close(),
  ]) {
    await expect(attempt()).rejects.toMatchObject({
      code: "A8N-TMO-001",
      cause: expect.objectContaining({ requestIds: [id] }),
    });
  }
  expect(transport.sends).toEqual(sends);
  expect(transport.sends.filter((sent) => sent === id)).toHaveLength(1);
  expect(ae.pendingRequests()).toMatchObject([{ id, state: "timed-out" }]);
}

/** Dispatch one call whose host side hangs past its deadline. */
async function timedOutCall(driver: AeDriver): Promise<{ id: string; error: TimeoutError }> {
  transport.armHang();
  const error = await driver
    .call("app.info", {}, { timeoutMs: 400 })
    .then(
      () => {
        throw new Error("expected a timeout");
      },
      (e: unknown) => e,
    );
  expect(error).toBeInstanceOf(TimeoutError);
  const id = transport.sends[transport.sends.length - 1];
  if (id === undefined) {
    throw new Error("expected the hung dispatch to be recorded");
  }
  return { id, error: error as TimeoutError };
}

describe("same-generation timed-out gate (#693)", () => {
  it.each(FOREIGN_RESULTS)("times out at response with a foreign envelope (ok=$ok)", { timeout: 10_000 }, async (foreign) => {
    const ae = await launchFake();
    const project = await ae.project();
    const before = transport.sends.length;
    transport.armHang(foreign);

    const error = await project.info().catch((caught: unknown) => caught);
    expect(transport.sends).toHaveLength(before + 1);
    const id = transport.sends.at(-1)!;
    expect(error).toBeInstanceOf(AfterEffectsError);
    expect(error).toMatchObject({
      cause: expect.objectContaining({
        name: "TimeoutError",
        phase: "response",
        requestId: id,
        cause: expect.objectContaining({
          name: "ProtocolError",
          message: expect.stringContaining(`result id mismatch: expected ${id}, received foreign`),
        }),
      }),
    });
    expect((error as AfterEffectsError).cause).toBeInstanceOf(TimeoutError);
    expect((error as AfterEffectsError).nextActions?.filter(
      (action) => action.allowed && (action.reason.code === "not-sent" || action.code === "bridge.host-error"),
    )).toEqual([]);
    await expectFollowupsHeld(ae, project, id);
  });

  it.each(FOREIGN_RESULTS)("refuses follow-ups on a late foreign envelope (ok=$ok)", { timeout: 10_000 }, async (foreign) => {
    const ae = await launchFake();
    const project = await ae.project();
    const before = transport.sends.length;
    transport.armHang();
    await expect(project.info()).rejects.toMatchObject({ cause: expect.any(TimeoutError) });
    expect(transport.sends).toHaveLength(before + 1);
    const id = transport.sends.at(-1)!;

    writeResult(id, foreign);
    await expectFollowupsHeld(ae, project, id);
  });

  it("refuses reads, mutations and quit unsent while the timed-out script may still run", async () => {
    const driver = makeDriver();
    await driver.start();
    const sendsBefore = transport.sends.length;

    const { id, error } = await timedOutCall(driver);
    expect(error.requestId).toBe(id);

    // The window is open: the host may still be executing the timed-out
    // script. Each later call waits inside its own deadline for the late
    // result, then is refused before anything is sent — reads included,
    // because the hazard is a script running *now*, not an unproven
    // history. The refusal names the request to reconcile.
    for (const attempt of [
      () => driver.call("app.info", {}, { timeoutMs: 200 }),
      () => driver.call("layer.applyEffect", APPLY_EFFECT, { timeoutMs: 200 }),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(TimedOutRequestHoldError);
    }
    await expect(driver.stop()).rejects.toBeInstanceOf(TimedOutRequestHoldError);
    expect(transport.sends.length).toBe(sendsBefore + 1);
    expect(transport.sends.filter((sent) => sent === id)).toHaveLength(1);
  });

  it("lifts itself when the late result lands, without resending the timed-out request", async () => {
    const driver = makeDriver();
    await driver.start();

    const { id } = await timedOutCall(driver);
    writeResult(id, FOREIGN_RESULTS[0]);
    await expect(driver.call("app.info", {}, { timeoutMs: 200 })).rejects.toBeInstanceOf(
      TimedOutRequestHoldError,
    );

    // The host finishes late: the entry script runs and its result file
    // lands. The next call reconciles it locally — no host contact — and
    // only then dispatches.
    transport.releaseHung();
    // releaseHung resolves asynchronously through the real invoke; give the
    // result write a tick before the next call probes the outbox.
    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(driver.call("app.info")).resolves.toBeDefined();
    expect(driver.pendingRequests()).toEqual([]);
    // The timed-out request was dispatched exactly once — the late result
    // was adopted, never resent.
    expect(transport.sends.filter((sent) => sent === id)).toHaveLength(1);

    // With the record reconciled the session is fully usable again,
    // including quit.
    const stopped = await driver.stop();
    expect(stopped.quit).toBe(true);
  });

  it("keeps holding while the result file is absent or unreadable, then adopts a late error", async () => {
    const driver = makeDriver();
    await driver.start();

    const { id } = await timedOutCall(driver);

    // A result file that is not a valid envelope proves nothing.
    writeFileSync(join(sessionRoot, "outbox", `${id}.result.json`), "not json{");
    await expect(driver.call("app.info", {}, { timeoutMs: 200 })).rejects.toBeInstanceOf(
      TimedOutRequestHoldError,
    );

    // A well-formed failure envelope is still proof the script finished:
    // the gate adopts the error outcome and lifts.
    writeFileSync(
      join(sessionRoot, "outbox", `${id}.result.json`),
      JSON.stringify({
        v: 1,
        id,
        ok: false,
        durationMs: 1,
        error: { name: "Error", message: "late host failure" },
      }),
    );
    await expect(driver.call("app.info")).resolves.toBeDefined();
    expect(transport.sends.filter((sent) => sent === id)).toHaveLength(1);
  });
});
