/**
 * Independent deadline enforcer (#641 D03; debug-execution
 * hard-timeout contract).
 *
 * The contract requires that termination of every task-owned process
 * is guaranteed within the final deadline D, enforced by something
 * *independent of the app, the automation calls and the initiating
 * agent* — remote disconnection or controller death must not cancel
 * the target-side deadline.
 *
 * This module is that enforcer's in-process form. Independence here
 * means structural, not magical:
 *
 *   - the enforcer owns its own monotonic clock reading and timer; it
 *     is not driven by the target's event loop, promises or callbacks;
 *   - `terminate` is an injected effect owned by the *caller* (the
 *     execution boundary), never reachable from target code — target
 *     code cannot disarm, extend or observe-cancel it;
 *   - `settle`/`abort` are the only ways to stand down, and standing
 *     down early does not erase the deadline: a late `settle` after T
 *     still records TIMEOUT_TERMINATED;
 *   - there is no "extend" operation. T and D are fixed at construction.
 *
 * What this does NOT prove: OS-level containment. The enforcer can kill
 * what it was told is owned; whether owned descendants can escape
 * (setsid/launchd/XPC on macOS) is the containment module's question,
 * answered separately and honestly.
 */

/** Monotonic clock — injectable for fault fixtures. */
export type MonotonicClock = {
  /** Milliseconds on a monotonic (non-wall) clock. */
  readonly now: () => number;
};

export const systemClock: MonotonicClock = {
  now: () => performance.now(),
};

/** Timer primitive — injectable so fixtures can fire deadlines deterministically. */
export type DeadlineTimer = {
  /** Schedule `fn` to run after `ms` on the monotonic timeline; returns a cancel handle. */
  readonly set: (ms: number, fn: () => void) => () => void;
};

export const systemTimer: DeadlineTimer = {
  set: (ms, fn) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

/** How the owned population is terminated at the deadline. */
export type TerminateEffect = () => void | Promise<void>;

/** Residual verification — must independently prove owned population is zero. */
export type ResidualProbe = () => Promise<ResidualVerdict> | ResidualVerdict;

export type ResidualVerdict = "zero" | "present" | "unknown";

export type DeadlineOutcome =
  /** Run completed and residuals proven zero by D. */
  | "completed"
  /** Deadline T fired; termination ran; residuals proven zero by D. */
  | "timeout-terminated"
  /** Run aborted by caller before T. */
  | "aborted"
  /** Deadline fired but residuals could not be proven zero by D. */
  | "cleanup-pending"
  /** Deadline itself was missed (enforcer could not fire in time). */
  | "deadline-violation";

export type EnforcerReport = {
  readonly outcome: DeadlineOutcome;
  /** Monotonic ms at which T fired, when it did. */
  readonly firedAt: number | null;
  /** Monotonic ms at which D verification completed. */
  readonly verifiedAt: number | null;
  readonly residual: ResidualVerdict | null;
};

export class DeadlineEnforcer {
  readonly #clock: MonotonicClock;
  readonly #timer: DeadlineTimer;
  readonly #terminate: TerminateEffect;
  readonly #residual: ResidualProbe;
  readonly #tMs: number;
  readonly #dMs: number;
  readonly #startedAt: number;
  #cancelT: (() => void) | null = null;
  #cancelD: (() => void) | null = null;
  #firedAt: number | null = null;
  #verifiedAt: number | null = null;
  #residualVerdict: ResidualVerdict | null = null;
  #settled = false;
  #outcome: DeadlineOutcome | null = null;
  #done: (() => void) | null = null;
  readonly #waitPromise: Promise<EnforcerReport>;

  /**
   * @param tMs execution deadline T (monotonic ms from start)
   * @param dMs final deadline D — must be >= tMs; residuals must be
   *   proven zero by this point
   * @param terminate effect invoked at T — owned by the caller, never
   *   reachable from target code
   * @param residual probe that independently verifies owned population
   *   is zero; returning "unknown" is a safety violation, not a pass
   */
  constructor(options: {
    readonly tMs: number;
    readonly dMs: number;
    readonly terminate: TerminateEffect;
    readonly residual: ResidualProbe;
    readonly clock?: MonotonicClock;
    readonly timer?: DeadlineTimer;
  }) {
    if (!(options.dMs >= options.tMs) || options.tMs < 0) {
      throw new Error("deadline enforcer requires 0 <= T <= D");
    }
    this.#clock = options.clock ?? systemClock;
    this.#timer = options.timer ?? systemTimer;
    this.#terminate = options.terminate;
    this.#residual = options.residual;
    this.#tMs = options.tMs;
    this.#dMs = options.dMs;
    this.#startedAt = this.#clock.now();
    this.#waitPromise = new Promise((resolve) => {
      this.#done = () =>
        resolve({
          outcome: this.#outcome ?? "deadline-violation",
          firedAt: this.#firedAt,
          verifiedAt: this.#verifiedAt,
          residual: this.#residualVerdict,
        });
    });
    this.#arm();
  }

  #arm(): void {
    this.#cancelT = this.#timer.set(this.#tMs, () => {
      void this.#onT();
    });
    this.#cancelD = this.#timer.set(this.#dMs, () => {
      void this.#onD();
    });
  }

  async #onT(): Promise<void> {
    if (this.#settled || this.#firedAt !== null) {
      return;
    }
    this.#firedAt = this.#clock.now() - this.#startedAt;
    try {
      await this.#terminate();
    } catch {
      // A failed terminate is itself a safety event; D-verification
      // still runs and will almost certainly report non-zero.
    }
  }

  async #onD(): Promise<void> {
    if (this.#settled) {
      return;
    }
    const elapsed = this.#clock.now() - this.#startedAt;
    this.#verifiedAt = elapsed;
    let verdict: ResidualVerdict;
    try {
      verdict = await this.#residual();
    } catch {
      verdict = "unknown";
    }
    this.#residualVerdict = verdict;
    // A D callback that runs materially late means the deadline itself
    // was missed — a hard safety violation regardless of residuals.
    const grace = Math.max(250, this.#dMs * 0.05);
    if (elapsed > this.#dMs + grace) {
      this.#finish("deadline-violation");
      return;
    }
    this.#finish(
      verdict === "zero"
        ? this.#firedAt !== null
          ? "timeout-terminated"
          : "completed"
        : "cleanup-pending",
    );
  }

  #finish(outcome: DeadlineOutcome): void {
    if (this.#settled) {
      return;
    }
    this.#settled = true;
    this.#cancelT?.();
    this.#cancelD?.();
    this.#cancelT = null;
    this.#cancelD = null;
    this.#outcome = outcome;
    this.#done?.();
  }

  /**
   * Caller signals the run ended (success, error, cancel). Work
   * finished before T means the pending terminate is disarmed — there
   * is nothing left to kill — but the D residual probe stays armed:
   * early completion never skips the zero-residual proof. If T already
   * fired, only D remains to decide the outcome.
   */
  settle(): void {
    if (this.#settled) {
      return;
    }
    if (this.#firedAt === null) {
      this.#cancelT?.();
      this.#cancelT = null;
    }
  }

  /**
   * Caller aborts before any deadline reasoning — the run is over but
   * residual proof is still owed by D. Same semantics as settle; kept
   * as a distinct name for call-site clarity.
   */
  abort(): void {
    this.settle();
  }

  /**
   * Await the final outcome. Resolves at D — the single verification
   * point — with the recorded result.
   */
  wait(): Promise<EnforcerReport> {
    return this.#waitPromise;
  }
}
