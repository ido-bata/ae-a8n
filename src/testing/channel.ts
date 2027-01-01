import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { SyntheticProbeAuthority, type SyntheticGrant, type SyntheticPlan } from "./probe.js";
import type { SyntheticTarget } from "./target.js";

const channel = "ae-a8n.synthetic-authority/v1";
const now = () => Number(process.hrtime.bigint()) / 1e6;

/** The supervising parent keeps the store, child handles and release policy.
 * A PID in a message is only a cross-check, never the source of ownership. */
export function superviseProbe(
  target: SyntheticTarget, plan: SyntheticPlan, job: string, runner: ChildProcess,
  worker?: { child: ChildProcess; startedMs: number },
) {
  const authority = new SyntheticProbeAuthority(target, plan);
  const children = worker ? [runner, worker.child] : [runner];
  const live = new Set(children);
  const connected = () => children.every(child => child.connected && child.pid !== undefined &&
    child.exitCode === null && child.signalCode === null);
  if (!connected() || live.size !== children.length) throw new Error("Invalid probe participants");
  for (const child of children) child.once("close", () => live.delete(child));
  let grant: SyntheticGrant | undefined;
  let spent = false;
  function receive(message: unknown) {
    if (!message || typeof message !== "object" || !("channel" in message) || message.channel !== channel) return;
    const request = message as Record<string, unknown>;
    const reply = (value?: SyntheticGrant) => {
      if (runner.connected) runner.send({ channel, id: request.id, value }, () => undefined);
    };
    try {
      if (spent || !connected() || request.pid !== runner.pid || request.job !== job) throw new Error("Foreign participant");
      if (request.action === "acquire" && !grant) {
        if (request.startedMs !== worker?.startedMs) throw new Error("Reset parent deadline");
        grant = authority.acquire(job, request.plan as SyntheticPlan, worker?.startedMs);
        reply(grant);
      } else if (request.action === "inherit" && grant) {
        spent = true;
        reply(authority.inherit(request.grant as SyntheticGrant));
      } else throw new Error("Unexpected handoff");
    } catch {
      spent = true;
      reply();
    }
  }
  runner.on("message", receive);
  runner.once("disconnect", () => runner.off("message", receive));
  return {
    get grant() { return grant; },
    get remaining() { return live.size; },
  };
}

/** Child-side adapter. No filesystem path or reconciliation capability. */
export function syntheticProbeClient() {
  function ask(fields: object, deadline: number): Promise<SyntheticGrant> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        process.off("disconnect", lost);
        process.off("message", receive);
      }
      function lost() {
        finish();
        reject(new Error("Synthetic authority unavailable or refused; do not retry"));
      }
      function receive(message: unknown) {
        if (!message || typeof message !== "object" || !("channel" in message) ||
            message.channel !== channel || !("id" in message) || message.id !== id) return;
        if (!("value" in message) || !message.value || now() >= deadline) return lost();
        finish();
        resolve(message.value as SyntheticGrant);
      }
      const budget = deadline - now();
      const timer = setTimeout(lost, Math.min(60000, Math.max(0, budget)));
      if (!Number.isFinite(budget) || budget <= 0 || !process.connected || !process.send) return lost();
      process.on("message", receive);
      process.once("disconnect", lost);
      try {
        process.send({ channel, id, pid: process.pid, ...fields }, error => { if (error) lost(); });
      } catch {
        lost();
      }
    });
  }
  return {
    acquire(job: string, plan: SyntheticPlan, startedMs?: number) {
      return ask({ action: "acquire", job, plan, startedMs }, (startedMs ?? now()) + plan.tMs);
    },
    inherit(grant: SyntheticGrant) {
      return ask({ action: "inherit", job: grant.job, grant }, grant.startedMs + grant.tMs);
    },
  };
}
