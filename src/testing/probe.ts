import type { SyntheticAttempt, SyntheticTarget } from "./target.js";

export interface SyntheticPlan {
  readonly schema: "ae-a8n.synthetic-probe/v1";
  readonly operation: "fake.version";
  readonly target: string;
  readonly resource: string;
  readonly candidate: string;
  readonly runner: string;
  readonly tMs: number;
  readonly dMs: number;
}

export interface SyntheticGrant extends SyntheticAttempt, SyntheticPlan {
  readonly startedMs: number;
}

const now = () => Number(process.hrtime.bigint()) / 1e6;

/** Installed by the test supervisor for one fixed target, never by a job. */
export class SyntheticProbeAuthority {
  readonly #target: SyntheticTarget;
  readonly #plan: SyntheticPlan;
  #handoff: SyntheticGrant | undefined;

  constructor(target: SyntheticTarget, plan: SyntheticPlan) {
    if (plan.schema !== "ae-a8n.synthetic-probe/v1" || plan.operation !== "fake.version" ||
        !plan.target.trim() || !plan.resource.trim() || !/^[a-f0-9]{64}$/.test(plan.runner) ||
        !/^[a-f0-9]{64}$/.test(plan.candidate) || !Number.isSafeInteger(plan.tMs) ||
        !Number.isSafeInteger(plan.dMs) || plan.tMs <= 0 || plan.dMs < plan.tMs ||
        plan.dMs > 60_000) throw new Error("Invalid synthetic plan");
    this.#target = target;
    this.#plan = Object.freeze({ ...plan });
  }

  acquire(job: string, plan: SyntheticPlan, startedMs = now()): SyntheticGrant {
    for (const field of Object.keys(this.#plan) as (keyof SyntheticPlan)[]) {
      if (plan[field] !== this.#plan[field]) throw new Error("Probe outside installed scope");
    }
    const elapsed = now() - startedMs;
    if (!Number.isFinite(startedMs) || startedMs <= 0 || elapsed < 0 || elapsed >= this.#plan.tMs) {
      throw new Error("Expired or invalid parent deadline");
    }
    const attempt = this.#target.acquire(job, this.#plan.candidate);
    const grant = Object.freeze({ ...this.#plan, ...attempt, startedMs });
    this.#handoff = grant;
    return grant;
  }

  /** A child consumes the parent's original grant once. Restart loses the
   * transfer capability, not the persistent claim. */
  inherit(grant: SyntheticGrant): SyntheticGrant {
    const expected = this.#handoff;
    if (!expected || (Object.keys(expected) as (keyof SyntheticGrant)[]).some(key => expected[key] !== grant[key])) {
      throw new Error("Stale or foreign handoff");
    }
    this.#target.assertPending(expected);
    if (now() >= expected.startedMs + expected.tMs) throw new Error("Inactive handoff");
    this.#handoff = undefined;
    return expected;
  }
}
