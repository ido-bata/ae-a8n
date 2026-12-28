import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Test-only management plane. The runner receives acquire, never the store or observer. */
export type SyntheticAttempt = {
  readonly generation: string;
  readonly nonce: string;
  readonly candidate: string;
  readonly job: string;
};

const populations = ["job", "owner", "powershell", "watcher", "helpers", "windows", "ports", "leases"] as const;

export type SyntheticAudit = {
  readonly attempt: SyntheticAttempt;
  readonly remaining: Record<typeof populations[number], number>;
  readonly protectedUnchanged: boolean;
  readonly deadlines: "met" | "violated" | "unknown";
  readonly complete: boolean;
};

function identity(attempt: SyntheticAttempt): string {
  const { generation, nonce, candidate, job } = attempt;
  return JSON.stringify({ generation, nonce, candidate, job });
}

/** One directory per simulated physical target, assigned outside the request. */
export class SyntheticTarget {
  #lease: { attempt: SyntheticAttempt; until: number; live: () => boolean; closed: () => boolean } | undefined;
  readonly #pending: string;
  readonly #root: string;
  readonly #observe: (attempt: SyntheticAttempt) => Promise<SyntheticAudit>;
  readonly #requalify: (attempt: SyntheticAttempt) => Promise<SyntheticAttempt | null>;

  constructor(root: string, observe: (attempt: SyntheticAttempt) => Promise<SyntheticAudit>,
    requalify: (attempt: SyntheticAttempt) => Promise<SyntheticAttempt | null>) {
    this.#root = root;
    this.#pending = join(root, "pending");
    this.#observe = observe;
    this.#requalify = requalify;
  }

  acquire(job: string, candidate: string, fence?: { until: number; live: () => boolean; closed: () => boolean }): SyntheticAttempt {
    if (typeof job !== "string" || !job.trim() || typeof candidate !== "string" ||
        !/^[a-f0-9]{64}$/.test(candidate)) throw new Error("Missing job or candidate");
    const attempt = Object.freeze({ generation: randomUUID(), nonce: randomUUID(), candidate, job });
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    if (fence && (!Number.isFinite(fence.until) || performance.now() >= fence.until || !fence.live())) {
      throw new Error("Inactive management deadline");
    }
    const record = fence ? JSON.stringify({ managed: true, attempt }) : identity(attempt);
    writeFileSync(this.#pending, record, { flag: "wx", flush: true, mode: 0o600 });
    if (fence) this.#lease = { ...fence, attempt };
    return attempt;
  }

  assertPending(attempt: SyntheticAttempt): void {
    const pending = readFileSync(this.#pending, "utf8");
    if (pending === identity(attempt)) return;
    // Reopening the directory cannot mint a new deadline or restore lost supervision.
    const lease = this.#lease;
    if (!lease || pending !== JSON.stringify({ managed: true, attempt: lease.attempt }) ||
        identity(attempt) !== identity(lease.attempt)) throw new Error("Stale attempt or lost supervisor");
    if (performance.now() >= lease.until || !lease.live()) throw new Error("Management deadline or supervision lost");
  }

  async reconcile(attempt: SyntheticAttempt, budgetMs = 5000): Promise<void> {
    if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 5000) {
      throw new Error("Invalid audit budget");
    }
    const deadline = Math.min(performance.now() + budgetMs, this.#lease?.until ?? Infinity);
    const bound = Object.freeze({ ...attempt });
    const expected = identity(bound);
    if (!/^[a-f0-9-]{36}$/.test(bound.generation)) throw new Error("Invalid generation");
    this.assertPending(bound);
    if (this.#lease && !this.#lease.closed()) throw new Error("Independent closure not established");
    const receipt = join(this.#root, bound.generation);
    // Persist the audit start before calling out. A restart or a lost response
    // must never turn an interrupted audit into an ordinary successful close.
    const interrupted = `${receipt}.audit`;
    let retry = false;
    try {
      writeFileSync(interrupted, expected, { flag: "wx", flush: true, mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" ||
          readFileSync(interrupted, "utf8") !== expected) throw error;
      retry = true;
    }
    const timer = new AbortController();
    const limit = delay(Math.max(0, deadline - performance.now()), undefined, { signal: timer.signal }).then(() => {
      throw new Error("Audit deadline exceeded");
    });
    let audit: SyntheticAudit;
    let qualification: SyntheticAttempt | null = null;
    try {
      audit = structuredClone(await Promise.race([this.#observe(bound), limit]));
      if (identity(audit.attempt) !== expected || audit.complete !== true ||
          audit.protectedUnchanged !== true || populations.some(key => audit.remaining[key] !== 0)) {
        throw new Error("Independent closure not established");
      }
      if (this.#lease && audit.deadlines === "violated") throw new Error("Managed deadline violated");
      if (this.#lease || retry || audit.deadlines !== "met") {
        qualification = structuredClone(await Promise.race([this.#requalify(bound), limit]));
        if (!qualification || identity(qualification) !== expected) throw new Error("Requalification required");
      }
    } finally {
      timer.abort();
    }
    // Only one observer can consume this generation, even if two reads raced.
    // Crashing between receipt and rename leaves the target quarantined.
    if (performance.now() >= deadline) throw new Error("Audit deadline exceeded");
    writeFileSync(`${receipt}.json`, JSON.stringify({ audit, qualification }), { flag: "wx", flush: true, mode: 0o600 });
    this.assertPending(bound);
    if (performance.now() >= deadline) throw new Error("Audit deadline exceeded");
    renameSync(this.#pending, `${receipt}.claim`);
    this.#lease = undefined;
  }
}
