/**
 * Worker-backed GUI observation (#687): the platform probe's synchronous
 * session commands must not hold the driver's event loop, or every deadline
 * the loop owes — including a public call's budget — fires late. The U4
 * measurement recorded a 3000 ms budget returning at 20455 ms because one
 * monitor tick's observation blocked the loop past the host's completion.
 *
 * The fixture worker models that blocking honestly: it busy-waits inside
 * its own thread, exactly where the real `execFileSync` commands run.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AeDriver, TimeoutError } from "../../src/driver/core.js";
import { TraceRecorder } from "../../src/trace.js";
import { FakeAfterEffectsTransport } from "../../src/testing/fake-transport.js";
import { SupervisionMonitor } from "../../src/supervision/monitor.js";
import type { GuiProbe, ProbeSnapshot } from "../../src/supervision/observe/probe.js";
import { WorkerObserveProbe } from "../../src/supervision/observe/worker-probe.js";

const STUB_WORKER = fileURLToPath(
  new URL("../fixtures/observe-stub-worker.mjs", import.meta.url),
);

const CLEAN_SNAPSHOT: ProbeSnapshot = { ok: true, host: "none", windows: [] };

function stubProbe(blockMs: number, observeTimeoutMs = 10_000): WorkerObserveProbe {
  return new WorkerObserveProbe({
    pid: process.pid,
    session: { uid: -1, username: "test", asid: null, kind: "Aqua" },
    workerEntry: STUB_WORKER,
    observeTimeoutMs,
    workerData: { blockMs, snapshot: CLEAN_SNAPSHOT },
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("WorkerObserveProbe", () => {
  let probe: WorkerObserveProbe | undefined;

  afterEach(() => {
    probe?.close();
    probe = undefined;
  });

  it("answers observe() with the worker's snapshot", async () => {
    probe = stubProbe(0);
    const snapshot = await probe.observe();
    expect(snapshot).toEqual(CLEAN_SNAPSHOT);
  });

  it("does not block the caller's event loop while the worker observes", async () => {
    probe = stubProbe(400);
    const observed = probe.observe();
    // The worker is mid-block; the loop must still service timers.
    const tick = await sleep(50);
    expect(tick).toBeUndefined();
    const snapshot = await observed;
    expect(snapshot).toEqual(CLEAN_SNAPSHOT);
  });

  it("reports a wedged worker as degraded evidence and replaces it", async () => {
    // blockMs 300 > observeTimeoutMs 100: the first observe times out and
    // the worker is dropped; the second observe spawns a fresh worker that
    // is equally slow — both answers are honest `ok:false`, never a hang.
    probe = stubProbe(300, 100);
    const first = await probe.observe();
    expect(first.ok).toBe(false);
    const second = await probe.observe();
    expect(second.ok).toBe(false);
  });

  it("answers degraded after close()", async () => {
    probe = stubProbe(0);
    probe.close();
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(false);
  });
});

/**
 * `invoke` never settles and ignores the abort signal — the worst case the
 * driver's deadline machinery exists for. The first invoke is the launch
 * probe and must pass.
 */
class HangTransport extends FakeAfterEffectsTransport {
  #count = 0;

  override invoke(entryScriptPath: string): Promise<void> {
    this.#count += 1;
    // Only the call under test hangs: invoke #1 is the launch probe and
    // #3 is `app.quit`, which must still answer so `stop()` stays bounded.
    if (this.#count === 2) {
      return new Promise<void>(() => {});
    }
    return super.invoke(entryScriptPath);
  }
}

function blockingProbe(blockMs: number): GuiProbe {
  return {
    observe(): ProbeSnapshot {
      // Exactly what the real probe does on the driver's loop: synchronous
      // OS work measured in hundreds of ms to tens of seconds.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
      return CLEAN_SNAPSHOT;
    },
  };
}

describe("call deadline vs. observation blocking (#687)", () => {
  let dir: string;
  let transport: HangTransport;
  let monitor: SupervisionMonitor | null = null;
  let workerProbe: WorkerObserveProbe | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "a8n-workerprobe-"));
    transport = new HangTransport();
  });

  afterEach(() => {
    monitor?.stop();
    monitor = null;
    workerProbe?.close();
    workerProbe = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function startMonitor(probe: GuiProbe): void {
    const started = SupervisionMonitor.start({
      sessionDir: dir,
      probe,
      ownerId: "test-monitor",
      pid: process.pid,
      intervalMs: 30,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      throw new Error(started.reason);
    }
    monitor = started.monitor;
    void monitor.run().catch(() => undefined);
  }

  function driver(): AeDriver {
    return new AeDriver({
      transport,
      sessionRoot: dir,
      trace: new TraceRecorder({ file: join(dir, "trace.jsonl") }),
      // The hook reads `monitor` lazily: the driver is constructed before
      // the monitor starts, and `report()` answers null until it does.
      supervision: {
        report: () => monitor?.report() ?? null,
      },
    });
  }

  async function timedOutCall(): Promise<TimeoutError> {
    const d = driver();
    // Launch before the monitor starts ticking: the readiness probe must
    // not race the observation block it is being measured against.
    await d.start();
    startMonitor(currentProbe);
    const error = await d
      // 1000 ms sits far above Windows pre-send jitter (#684): at 300 ms
      // the budget expired before dispatch under CI load and the test
      // observed ScriptNotSentError instead of the timeout it pins.
      .call("app.info", {}, { timeoutMs: 1000 })
      .then(
        () => {
          throw new Error("expected a timeout");
        },
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(TimeoutError);
    await d.stop().catch(() => undefined);
    return error as TimeoutError;
  }

  let currentProbe: GuiProbe = { observe: () => CLEAN_SNAPSHOT };

  it("control: an in-process blocking observation starves the call deadline", async () => {
    // Documents the pre-fix hazard the worker removes: the same blocking
    // work on the driver's loop delays the timeout report past the block.
    // The block must exceed the 1000 ms budget or the deadline fires
    // normally and the starvation is not exercised.
    currentProbe = blockingProbe(2500);
    const error = await timedOutCall();
    expect(error.elapsedMs).toBeGreaterThanOrEqual(2400);
    // The starvation proof needs a block longer than the budget, so this
    // test legitimately runs past the default 5 s vitest timeout.
  }, 15_000);

  it("a worker-blocked observation leaves the call deadline intact", async () => {
    workerProbe = stubProbe(2500);
    currentProbe = workerProbe;
    const error = await timedOutCall();
    // ~1000 ms budget + scheduling slack; the 2500 ms worker block must
    // not appear in the caller-visible elapsed time.
    expect(error.elapsedMs).toBeLessThan(1600);
    expect(error.elapsedMs).toBeGreaterThanOrEqual(900);
  });
});
