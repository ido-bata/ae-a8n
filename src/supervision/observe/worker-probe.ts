/**
 * `GuiProbe` whose observations run on a worker thread (#687).
 *
 * The platform observation stack (`MacGuiProbe` over `MacGuiRecovery`)
 * is synchronous end to end: every `observe()` shells out through
 * `execFileSync`-shaped session commands whose worst case is tens of
 * seconds on a busy or AX-unserviceable host. On the driver's event loop
 * that block delays every deadline the loop owes — the U4 measurement
 * recorded a 3000 ms call budget returning at 20455 ms for exactly this
 * reason.
 *
 * This probe keeps the contract (`observe()` still answers one
 * `ProbeSnapshot`) but moves the blocking work into
 * `worker-entry.ts`: the worker builds the same observation
 * stack from serializable data and answers one snapshot per request.
 * The driver's loop only ever awaits the round-trip, so a slow
 * observation degrades supervision freshness — never the caller's
 * deadline.
 *
 * Failure is honest: a worker that cannot start, dies, or misses its
 * bound answers `{ ok: false }` — degraded evidence, never a clean
 * screen and never a thrown tick.
 */

import { Worker } from "node:worker_threads";

import type { MacSession } from "../../driver/runtime/mac-session.js";
import type { GuiProbe, ProbeSnapshot } from "./probe.js";

/**
 * Bound for one observation round-trip. The worker's own commands are
 * already clamped (`boundedObservationRunSession`, 10s each, ~3 commands
 * plus the census), so 45s covers the honest worst case with margin; a
 * worker that cannot answer inside it is wedged and is replaced.
 */
export const OBSERVE_WORKER_TIMEOUT_MS = 45_000;

export type WorkerObserveProbeOptions = {
  /** The After Effects pid the worker observes. */
  readonly pid: number;
  /** The GUI session the pid was proven to live in. */
  readonly session: MacSession;
  /** Prebuilt `window-ops` helpers dir; the worker compiles its own when absent. */
  readonly windowOpsHelpersDir?: string | null;
  /**
   * Test seam: an alternate worker entry (plain JS the runtime can load
   * directly). Production always uses the compiled sibling module.
   */
  readonly workerEntry?: string | URL;
  /** Round-trip bound override for tests. */
  readonly observeTimeoutMs?: number;
  /**
   * Extra workerData fields merged under the reserved keys (`pid`,
   * `session`, `windowOpsHelpersDir`) — a test seam for fixture workers.
   */
  readonly workerData?: Record<string, unknown>;
};

type PendingObserve = {
  readonly resolve: (snapshot: ProbeSnapshot) => void;
  readonly timer: NodeJS.Timeout;
};

export class WorkerObserveProbe implements GuiProbe {
  readonly #options: WorkerObserveProbeOptions;
  readonly #timeoutMs: number;
  #worker: Worker | null = null;
  #seq = 0;
  #pending = new Map<number, PendingObserve>();
  #closed = false;

  constructor(options: WorkerObserveProbeOptions) {
    this.#options = options;
    this.#timeoutMs = options.observeTimeoutMs ?? OBSERVE_WORKER_TIMEOUT_MS;
  }

  observe(): Promise<ProbeSnapshot> {
    if (this.#closed) {
      return Promise.resolve({
        ok: false,
        reason: "the observation worker is closed",
      });
    }
    const worker = this.#ensureWorker();
    if (worker === null) {
      return Promise.resolve({
        ok: false,
        reason: "the observation worker could not be started",
      });
    }
    const id = ++this.#seq;
    return new Promise<ProbeSnapshot>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        // A worker that missed its bound is wedged: its synchronous
        // observation cannot be interrupted, so the only honest recovery
        // is to replace it — the next observe() spawns a fresh worker.
        this.#dropWorker(`observation exceeded ${this.#timeoutMs}ms`);
        resolve({
          ok: false,
          reason: `the observation worker did not answer within ${this.#timeoutMs}ms`,
        });
      }, this.#timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, timer });
      worker.postMessage({ type: "observe", id });
    });
  }

  /** Terminate the worker and release pending observations as degraded. */
  close(): void {
    this.#closed = true;
    this.#dropWorker("the observation worker was closed");
  }

  #ensureWorker(): Worker | null {
    if (this.#worker !== null) {
      return this.#worker;
    }
    const entry =
      this.#options.workerEntry ??
      new URL("./worker-entry.js", import.meta.url);
    let worker: Worker;
    try {
      worker = new Worker(entry, {
        workerData: {
          ...(this.#options.workerData ?? {}),
          pid: this.#options.pid,
          session: this.#options.session,
          windowOpsHelpersDir: this.#options.windowOpsHelpersDir ?? null,
        },
      });
    } catch {
      return null;
    }
    worker.on("message", (message: { type?: unknown; id?: unknown; snapshot?: ProbeSnapshot }) => {
      if (message?.type !== "snapshot" || typeof message.id !== "number") {
        return;
      }
      const pending = this.#pending.get(message.id);
      if (pending === undefined) {
        return;
      }
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(message.snapshot ?? { ok: false, reason: "empty observation reply" });
    });
    worker.on("error", () => {
      // A stale worker's late events must not touch the current
      // generation: after a timeout drop, `terminate()` resolves
      // asynchronously and the next `observe()` may already have spawned
      // a replacement — an unguarded `exit`/`error` from the old worker
      // would kill the new one and fail its pending observations (#687).
      if (this.#worker === worker) {
        this.#dropWorker("the observation worker failed");
      }
    });
    worker.on("exit", () => {
      if (this.#worker === worker) {
        this.#dropWorker("the observation worker exited");
      }
    });
    this.#worker = worker;
    return worker;
  }

  #dropWorker(reason: string): void {
    const worker = this.#worker;
    this.#worker = null;
    if (worker !== null) {
      worker.removeAllListeners("message");
      worker.terminate().catch(() => undefined);
    }
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, reason });
    }
  }
}
