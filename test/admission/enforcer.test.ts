/**
 * Deadline enforcer fault fixtures (#641 D03; debug-execution
 * hard-timeout contract).
 *
 * Deterministic via injected clock + timer: fixtures fire deadlines
 * manually, never sleep. Covers the contract's fault list — infinite
 * loop (ignored graceful exit), blocked modal equivalent (terminate
 * hangs → D still verifies), controller death (enforcer is independent
 * of the caller's async context), detached helper (residual probe
 * reports non-zero), remote disconnect (caller promise abandoned —
 * enforcer still fires), stalled evidence (residual "unknown"),
 * deadline miss, PID-reuse-safe identity is the caller's probe job,
 * setup failure before launch, and repeated runs.
 */

import { describe, expect, it } from "vitest";

import {
  DeadlineEnforcer,
  type DeadlineTimer,
  type MonotonicClock,
} from "../../src/admission/enforcer.js";

/** A manually advanced monotonic clock. */
function fakeClock(start = 0) {
  let now = start;
  const clock: MonotonicClock = { now: () => now };
  return {
    clock,
    advance: (ms: number) => {
      now += ms;
    },
    set: (v: number) => {
      now = v;
    },
  };
}

/** A timer queue the test fires explicitly, in schedule order. */
function fakeTimer() {
  const queue: { at: number; fn: () => void; cancelled: boolean }[] = [];
  let now = 0;
  const timer: DeadlineTimer = {
    set: (ms, fn) => {
      const entry = { at: now + ms, fn, cancelled: false };
      queue.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
  return {
    timer,
    /** Fire every scheduled callback whose deadline has passed, in order. */
    async fireUntil(limitMs: number) {
      for (;;) {
        const next = queue
          .filter((entry) => !entry.cancelled && entry.at <= now + limitMs)
          .sort((a, b) => a.at - b.at)[0];
        if (next === undefined) {
          return;
        }
        now = Math.max(now, next.at);
        next.cancelled = true;
        next.fn();
        // Let microtasks (the async deadline handlers) run.
        await Promise.resolve();
        await Promise.resolve();
      }
    },
    pending: () => queue.filter((entry) => !entry.cancelled).length,
  };
}

function harness(options: {
  readonly tMs?: number;
  readonly dMs?: number;
  readonly terminate?: () => void | Promise<void>;
  readonly residual?: () => "zero" | "present" | "unknown" | Promise<"zero" | "present" | "unknown">;
}) {
  const time = fakeClock();
  const timers = fakeTimer();
  // The timer's `now` must track the clock — wire them together.
  const clock: MonotonicClock = {
    now: () => time.clock.now(),
  };
  let terminated = 0;
  const enforcer = new DeadlineEnforcer({
    tMs: options.tMs ?? 100,
    dMs: options.dMs ?? 200,
    terminate: () => {
      terminated += 1;
      return options.terminate?.();
    },
    residual: options.residual ?? (() => "zero"),
    clock,
    timer: {
      set: (ms, fn) => {
        // Route through fakeTimer but keep its internal `now` synced to
        // the shared clock by advancing it lazily is complex — instead
        // schedule against absolute clock values directly.
        return timers.timer.set(ms, fn);
      },
    },
  });
  return { enforcer, time, timers, terminated: () => terminated };
}

describe("DeadlineEnforcer", () => {
  it("completes cleanly: settle before T, zero residuals at D", async () => {
    const { enforcer, timers } = harness({});
    enforcer.settle();
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("completed");
    expect(report.firedAt).toBeNull();
    expect(report.residual).toBe("zero");
  });

  it("infinite loop: T fires terminate, residuals zero → timeout-terminated", async () => {
    const { enforcer, timers, terminated } = harness({});
    // Work never settles — the infinite-loop fixture.
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    expect(terminated()).toBe(1);
    expect(report.outcome).toBe("timeout-terminated");
    expect(report.firedAt).not.toBeNull();
  });

  it("ignored graceful exit / hung terminate: D still verifies independently", async () => {
    const { enforcer, timers } = harness({
      terminate: () => new Promise(() => {}), // never resolves — hung kill
    });
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    // terminate hung, but the D timer is independent → outcome decided by residuals
    expect(report.outcome).toBe("timeout-terminated");
  });

  it("detached helper escape: residual probe reports present → cleanup-pending", async () => {
    const { enforcer, timers } = harness({ residual: () => "present" });
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("cleanup-pending");
    expect(report.residual).toBe("present");
  });

  it("stalled evidence / unknown residual is a safety violation, never a pass", async () => {
    const { enforcer, timers } = harness({ residual: () => "unknown" });
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("cleanup-pending");
  });

  it("controller death: abandoning the caller's promise does not cancel the deadline", async () => {
    const { enforcer, timers, terminated } = harness({});
    // Simulate controller death: nobody awaits wait(); the enforcer's
    // timers are independent of any caller context.
    void enforcer.wait();
    await timers.fireUntil(300);
    expect(terminated()).toBe(1);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("timeout-terminated");
  });

  it("remote disconnect mid-run: terminate still fires at T", async () => {
    const { enforcer, timers, terminated } = harness({});
    // "Disconnect" = settle never called; only timers matter.
    await timers.fireUntil(150);
    expect(terminated()).toBe(1);
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("timeout-terminated");
  });

  it("deadline miss: a materially late D callback is a hard violation", async () => {
    const time = fakeClock();
    const timers = fakeTimer();
    const enforcer = new DeadlineEnforcer({
      tMs: 100,
      dMs: 200,
      terminate: () => {},
      residual: () => "zero",
      clock: time.clock,
      timer: timers.timer,
    });
    // Jump the clock far past D before firing — the enforcer observes
    // the lateness honestly.
    time.set(10_000);
    await timers.fireUntil(10_000);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("deadline-violation");
  });

  it("setup failure before launch: constructor rejects T > D", () => {
    expect(
      () =>
        new DeadlineEnforcer({
          tMs: 300,
          dMs: 200,
          terminate: () => {},
          residual: () => "zero",
        }),
    ).toThrow(/0 <= T <= D/);
  });

  it("repeated runs: each enforcer is independent, no shared state", async () => {
    const first = harness({});
    const second = harness({});
    first.enforcer.settle();
    await first.timers.fireUntil(300);
    await second.timers.fireUntil(300);
    expect((await first.enforcer.wait()).outcome).toBe("completed");
    expect((await second.enforcer.wait()).outcome).toBe("timeout-terminated");
  });

  it("terminate throwing is contained: D verification still decides", async () => {
    const { enforcer, timers } = harness({
      terminate: () => {
        throw new Error("kill failed");
      },
      residual: () => "present",
    });
    await timers.fireUntil(300);
    const report = await enforcer.wait();
    expect(report.outcome).toBe("cleanup-pending");
  });
});
