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

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AfterEffects, AfterEffectsError } from "../../src/api/index.js";
import { AeDriver, TimeoutError, TimedOutRequestHoldError } from "../../src/driver/core.js";
import { SessionSupervision } from "../../src/driver/runtime/supervision-session.js";
import { buildHostScript } from "../../src/extension-manifest.js";
import { TraceRecorder } from "../../src/trace.js";
import { FakeAfterEffectsTransport } from "../../src/testing/fake-transport.js";
import { SupervisionMonitor } from "../../src/supervision/monitor.js";
import type { GuiProbe, ProbeSnapshot } from "../../src/supervision/observe/probe.js";
import { WorkerObserveProbe } from "../../src/supervision/observe/worker-probe.js";

const STUB_WORKER = fileURLToPath(
  new URL("../fixtures/observe-stub-worker.mjs", import.meta.url),
);
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOST_SCRIPT = join(PACKAGE_ROOT, "host", "a8n.js");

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

  it("a stale worker's late exit cannot drop the next generation", async () => {
    // Generation control: worker #1 never answers and exits by itself at
    // 400 ms; the 100 ms observe bound drops it first, so worker #2 is
    // already running when #1's `exit` event lands. Before the guard, the
    // stale `exit` called `#dropWorker` unconditionally and killed #2 —
    // its pending observation answered `ok:false` instead of the snapshot.
    const stateDir = mkdtempSync(join(tmpdir(), "a8n-worker-gen-"));
    const stateFile = join(stateDir, "worker-generation");
    probe = new WorkerObserveProbe({
      pid: process.pid,
      session: { uid: -1, username: "test", asid: null, kind: "Aqua" },
      workerEntry: STUB_WORKER,
      observeTimeoutMs: 100,
      workerData: { selfExitMs: 400, stateFile, snapshot: CLEAN_SNAPSHOT },
    });
    const first = await probe.observe();
    expect(first.ok).toBe(false);
    // Worker #2 spawns on this call; #1's exit (~400 ms) lands afterwards.
    const second = await probe.observe();
    expect(second).toEqual(CLEAN_SNAPSHOT);
    await sleep(500);
    // The stale exit must not have poisoned the live generation either.
    const third = await probe.observe();
    expect(third).toEqual(CLEAN_SNAPSHOT);
    rmSync(stateDir, { recursive: true, force: true });
  }, 15_000);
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
  let wiredSupervision: SessionSupervision | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "a8n-workerprobe-"));
    transport = new HangTransport();
  });

  afterEach(() => {
    wiredSupervision?.stop();
    wiredSupervision = null;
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
      // The hung invoke under test never writes a result, so a quit after
      // the timeout legitimately waits the timed-out gate's budget before
      // being refused (#693); keep that wait far below the test budget.
      quitTimeoutMs: 400,
      trace: new TraceRecorder({ file: join(dir, "trace.jsonl") }),
      // The hook reads the supervision source lazily, exactly as
      // `openAfterEffects` wires it: a `SessionSupervision` when one is
      // running, else the bare monitor, else null.
      supervision: {
        report: () => wiredSupervision?.report() ?? monitor?.report() ?? null,
        subscribe: (listener) =>
          wiredSupervision?.subscribe(listener) ?? (() => undefined),
        dispatch: (event) => wiredSupervision?.dispatch(event) ?? false,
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

  it("driver dispatch honors the strict 3 s budget under real supervision wiring", async () => {
    // #687 audit: `ae.call` bottoms out in this same `driver.call`, so the
    // measurement goes through the driver's public dispatch with the
    // *production* supervision wiring — a real `SessionSupervision`
    // (monitor + durable state + publish subscription) whose probe is the
    // worker-backed observation stack over a fixture worker that stalls
    // synchronously for longer than the budget. The budget is the U4
    // scenario's own 3000 ms, measured from outside the call; the #682
    // oracle's +500 ms receipt slack is not accepted here either.
    workerProbe = new WorkerObserveProbe({
      pid: process.pid,
      session: { uid: -1, username: "test", asid: null, kind: "Aqua" },
      workerEntry: STUB_WORKER,
      workerData: { blockMs: 6000, snapshot: CLEAN_SNAPSHOT },
    });
    const d = driver();
    await d.start();
    const supervision = SessionSupervision.start({
      sessionRoot: dir,
      pid: process.pid,
      epoch: d.sessionId,
      // The win32 seam is the cross-platform test path windows.test.ts
      // already uses; the injected probe is wrapped by the same pid
      // re-proof production applies on that platform.
      target: { platform: "win32", session: { sessionId: 1 } },
      platform: "win32",
      probe: {
        observe: () => workerProbe!.observe(),
        close: () => workerProbe!.close(),
      },
      verifyPid: () => true,
      intervalMs: 30,
      pendingRequests: () => d.pendingRequests(),
    });
    expect(supervision).not.toBeNull();
    try {
      wiredSupervision = supervision;
      const startedAt = performance.now();
      const error = await d
        // `operationStart` marks this the way `session.call` marks every
        // public operation: the bounded path (`waitCutoff`) reserves its
        // settlement headroom inside the budget, so the receipt — not
        // budget + post-timeout census — is what the strict bound measures.
        .call("app.info", {}, { timeoutMs: 3000, operationStart: startedAt })
        .then(
          () => {
            throw new Error("expected a timeout");
          },
          (e: unknown) => e,
        );
      const externalMs = performance.now() - startedAt;
      expect(error).toBeInstanceOf(TimeoutError);
      // Strict budget, same contract as the public `ae.call` test below:
      // 3001 ms is a failure, not a pass — the stalled worker must add
      // nothing to the caller-visible receipt.
      expect(externalMs).toBeLessThanOrEqual(3000);
      expect(externalMs).toBeGreaterThanOrEqual(2900);
      expect((error as TimeoutError).elapsedMs).toBeLessThanOrEqual(3000);
    } finally {
      wiredSupervision?.stop();
      wiredSupervision = null;
      await d.stop().catch(() => undefined);
    }
  }, 20_000);
});

/**
 * The hang is armed by the test *after* launch, so the only dispatch it can
 * catch is the `ae.call` under measurement. `sends` counts armed dispatches:
 * the audit's "one send" is exactly one transport invoke for the timed-out
 * request — proof it was never resent.
 */
class ArmedHangTransport extends FakeAfterEffectsTransport {
  #hangArmed = false;
  sends = 0;

  armHang(): void {
    this.#hangArmed = true;
  }

  override invoke(entryScriptPath: string): Promise<void> {
    if (this.#hangArmed) {
      // One-shot: the timed-out request is dispatched once and never
      // resent; later calls (the session-continuation probe, quit) answer.
      this.#hangArmed = false;
      this.sends += 1;
      return new Promise<void>(() => {});
    }
    return super.invoke(entryScriptPath);
  }
}

describe("public ae.call under real supervision wiring (#687)", () => {
  const BUDGET_MS = 3_000;
  let dir: string;
  let transport: ArmedHangTransport;
  let ae: AfterEffects | null = null;
  let workerProbe: WorkerObserveProbe | undefined;
  let launchedSupervision: SessionSupervision | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "a8n-public-call-"));
    transport = new ArmedHangTransport();
    launchedSupervision = null;
  });

  afterEach(async () => {
    if (ae !== null) {
      // Bounded: a wedged quit must not hang the suite; the fake host
      // answers, so this only guards against a regression.
      await Promise.race([
        ae.close({ unsavedChanges: "discard" }).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
      ae = null;
    }
    workerProbe?.close();
    workerProbe = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns within the strict 3000 ms budget with one send and UNKNOWN delivery", async () => {
    // #687 re-audit: the earlier measurement went through `driver.call`
    // directly because no seam let a fake transport reach supervision.
    // `LaunchOptions.supervisionStart` now supplies the real
    // `SessionSupervision` — monitor, durable state, publish/subscribe and
    // dispatch, the same object `openAfterEffects` builds — while the call
    // enters through the public `ae.call` extension entry, which bottoms
    // out in the same `session.call` → `driver.call` dispatch every
    // built-in operation uses. The probe is the worker-backed stack over a
    // fixture worker that stalls synchronously longer than the budget:
    // the same stalled monitoring worker the audit names.
    const hostScript = join(dir, "ext-host.js");
    const built = buildHostScript(readFileSync(HOST_SCRIPT, "utf-8"), [
      { name: "probe.echo", source: "function (params) { return params; }" },
    ]);
    if (!built.ok) {
      throw new Error("host script build failed");
    }
    writeFileSync(hostScript, built.source);

    ae = await AfterEffects.launch({
      sessionRoot: dir,
      transport,
      hostScript,
      supervisionStart: ({ driver: d, sessionRoot, trace }) => {
        workerProbe = new WorkerObserveProbe({
          pid: process.pid,
          session: { uid: -1, username: "test", asid: null, kind: "Aqua" },
          workerEntry: STUB_WORKER,
          workerData: { blockMs: 6_000, snapshot: CLEAN_SNAPSHOT },
        });
        launchedSupervision = SessionSupervision.start({
          sessionRoot,
          pid: process.pid,
          epoch: d.sessionId,
          // The win32 seam is the cross-platform test path the driver-level
          // measurement already uses; the injected probe is wrapped by the
          // same pid re-proof production applies on that platform.
          target: { platform: "win32", session: { sessionId: 1 } },
          platform: "win32",
          probe: {
            observe: () => workerProbe!.observe(),
            close: () => workerProbe!.close(),
          },
          verifyPid: () => true,
          intervalMs: 30,
          pendingRequests: () => d.pendingRequests(),
          trace,
        });
        return launchedSupervision;
      },
    });
    // The seam must have produced a live monitor — otherwise the call below
    // proves nothing about supervision wiring.
    expect(launchedSupervision).not.toBeNull();
    expect(ae.supervisionState().status).toBe("observed");

    transport.armHang();
    const startedAt = performance.now();
    const error = await ae.call("probe.echo", {}, { timeoutMs: BUDGET_MS }).then(
      () => {
        throw new Error("expected a timeout");
      },
      (e: unknown) => e,
    );
    const externalMs = performance.now() - startedAt;

    // The public surface wraps the driver's TimeoutError in
    // AfterEffectsError (`contextualise`), preserving it as `cause` and
    // copying `hostCondition`/`blockingDialogClass` onto the wrapper.
    expect(error).toBeInstanceOf(AfterEffectsError);
    const cause = (error as AfterEffectsError).cause;
    expect(cause).toBeInstanceOf(TimeoutError);
    const timeout = cause as TimeoutError;
    // Strict budget on the monotonic clock: the #682 oracle's +500 ms
    // receipt slack is not accepted — 3001 ms is a failure, not a pass.
    // The bounded call path reserves its settlement headroom inside the
    // budget (`waitCutoff`), so meeting 3000 ms here means the stalled
    // worker added nothing to the caller-visible receipt.
    expect(externalMs).toBeLessThanOrEqual(BUDGET_MS);
    expect(externalMs).toBeGreaterThanOrEqual(BUDGET_MS - 100);
    expect(timeout.elapsedMs).toBeLessThanOrEqual(BUDGET_MS);
    // Exactly one dispatch for the timed-out request — never resent.
    expect(transport.sends).toBe(1);
    // UNKNOWN delivery is preserved, and the bounded path attaches no
    // host-condition census: "unknown" is the honest classification, not
    // a diagnostic guess (`hostState()` would have answered
    // "unresponsive" had the census run).
    expect(timeout.delivery).toBe("unknown");
    expect(timeout.hostCondition).toBe("unknown");
    // The timed-out request may still be executing host-side: the
    // same-generation gate (#693) refuses the next dispatch unsent rather
    // than risk the second-script contention — reads included, because
    // the hazard is a script running *now*, not an unproven history. The
    // gate waits inside the caller's own budget first; 500 ms is enough
    // to prove no late result is coming from this fixture.
    const held = await ae.call("probe.echo", {}, { timeoutMs: 500 }).then(
      () => {
        throw new Error("expected the timed-out hold");
      },
      (e: unknown) => e,
    );
    expect(held).toBeInstanceOf(AfterEffectsError);
    expect((held as AfterEffectsError).code).toBe("A8N-TMO-001");
    expect((held as AfterEffectsError).cause).toBeInstanceOf(TimedOutRequestHoldError);
    // Still exactly one send: the hold refused before dispatch.
    expect(transport.sends).toBe(1);
    // The late result lands: the next call reconciles it locally — no
    // host contact — and proceeds. The timed-out request is never resent.
    writeFileSync(
      join(dir, "outbox", `${timeout.requestId}.result.json`),
      JSON.stringify({
        v: 1,
        id: timeout.requestId,
        ok: true,
        durationMs: 1,
        result: { name: "Late Project" },
      }),
    );
    await expect(ae.version()).resolves.toBeTruthy();
    expect(transport.sends).toBe(1);
  }, 20_000);
});
