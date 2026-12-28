import type { ChildProcess } from "node:child_process";
import { sign, type KeyObject } from "node:crypto";
import type { SyntheticTarget } from "./target.js";

const channel = "ae-a8n.managed-fake/v1";
const spec = "ae-test:managed-fake/v1";
const now = () => Number(process.hrtime.bigint()) / 1e6;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Installed by the outer test owner before it sends a job to its worker.
 * The runner is a separate direct child; neither child gets the store. */
export function managedJob(target: SyntheticTarget, worker: ChildProcess, scope: {
  job: string; candidate: string; tMs: number; dMs: number; fault: "none" | "lost-response";
  ownerKey: KeyObject;
}) {
  const { job, candidate, tMs, dMs, fault, ownerKey } = scope;
  const until = performance.now() + dMs;
  const origin = now();
  if (ownerKey.type !== "private" || ownerKey.asymmetricKeyType !== "ed25519" || !uuid.test(job) ||
      !worker.pid || !worker.connected || !Number.isSafeInteger(tMs) || !Number.isSafeInteger(dMs) ||
      tMs <= 250 || dMs < tMs || dMs > 60000 || !/^[a-f0-9]{64}$/.test(candidate) ||
      (fault !== "none" && fault !== "lost-response")) throw new Error("Invalid managed scope");
  let claimed = false;
  let supervised = true;
  let settled = false;
  let runnerClosed = false;
  let workerClosed = false;
  let challenge: string | undefined;
  function attest<T extends object>(child: ChildProcess, payload: T) {
    const bytes = JSON.stringify([process.pid, child.pid, payload]);
    return { ...payload, signature: sign(null, Buffer.from(bytes), ownerKey).toString("base64") };
  }
  worker.once("disconnect", () => { if (!settled) supervised = false; });
  worker.once("close", () => { workerClosed = worker.exitCode === 0; });
  function identify(value: Record<string, unknown>) {
    if (value?.channel !== channel || value.action !== "identify") return;
    worker.off("message", identify);
    if (!supervised || typeof value.id !== "string" || !uuid.test(value.id) || now() >= origin + tMs - 250) return;
    challenge = value.id;
    worker.send(attest(worker, { channel, action: "owner", id: challenge, job, candidate, spec, origin, tMs, dMs }),
      error => { if (error) supervised = false; });
  }
  worker.on("message", identify);
  worker.once("close", () => worker.off("message", identify));
  function acquire(peer: ChildProcess, message: Record<string, unknown>) {
    const { started, id } = message;
    if (peer !== worker || !worker.connected || !challenge || id !== challenge || claimed || message.channel !== channel ||
        message.job !== job || message.spec !== spec || message.candidate !== candidate ||
        message.tMs !== tMs || typeof id !== "string" || !uuid.test(id) || typeof started !== "number" ||
        !Number.isFinite(started) || started < origin || started > now() || now() >= origin + tMs - 250) {
      throw new Error("Invalid worker acquisition");
    }
    claimed = true;
    const attempt = target.acquire(job, candidate, {
      until, live: () => supervised, closed: () => settled && workerClosed && runnerClosed,
    });
    const { generation } = attempt;
    let bound = false;
    return {
      attempt, origin,
      bind(runner: ChildProcess) {
        if (bound || !supervised || !worker.connected || !runner.pid || !runner.connected || runner === worker ||
            now() >= origin + tMs - 250) throw new Error("Invalid runner");
        target.assertPending(attempt);
        bound = true;
        let inherited = false;
        let request: string | undefined;
        let accepted: string | undefined;
        let sent = 0;
        let stoppedAt: number | undefined;
        const stop = () => {
          if (stoppedAt === undefined && runner.exitCode === null && runner.signalCode === null && runner.kill("SIGKILL")) {
            stoppedAt = now() - origin;
            if (stoppedAt > tMs) supervised = false;
            settled = supervised && inherited && sent === 1;
          }
        };
        const timer = setTimeout(stop, Math.max(0, origin + tMs - 250 - now()));
        runner.once("close", () => {
          clearTimeout(timer);
          runnerClosed = true;
          if (now() >= origin + dMs || (stoppedAt === undefined && runner.exitCode !== 0)) supervised = false;
        });
        worker.once("disconnect", stop);
        runner.on("message", (value: Record<string, unknown>) => {
          if (value?.channel !== channel) return;
          if (value.action === "sent" && inherited && value.generation === generation) {
            sent++;
            return;
          }
          if (value.action === "complete" && inherited && supervised && !accepted && sent === 1 &&
              fault === "none" && worker.connected && runner.connected && value.request === request &&
              value.generation === generation && value.job === job && value.candidate === candidate &&
              value.spec === spec && value.started === origin && value.tMs === tMs && value.dMs === dMs &&
              typeof value.reportSha256 === "string" && /^[a-f0-9]{64}$/.test(value.reportSha256) &&
              now() < origin + tMs - 250) {
            try {
              target.assertPending(attempt);
              if (now() >= origin + tMs - 250) throw new Error("Completion expired");
              accepted = value.reportSha256;
              runner.send(attest(runner, value), error => { if (error) { supervised = false; stop(); } });
            } catch {
              supervised = false;
              stop();
            }
            return;
          }
          if (!worker.connected || !runner.connected || inherited || value.spec !== spec ||
              value.action !== "inherit" || typeof value.request !== "string" || !uuid.test(value.request) ||
              now() >= origin + tMs - 250) {
            supervised = false;
            stop();
            return;
          }
          try {
            target.assertPending(attempt);
            inherited = true;
            request = value.request;
            runner.send(attest(runner, { channel, request: value.request, spec, generation, started: origin,
              tMs, dMs, fault, job, candidate }), error => { if (error) { supervised = false; stop(); } });
          } catch {
            stop();
          }
        });
        return {
          get sent() { return sent; },
          get stoppedAt() { return stoppedAt; },
          report(reportSha256: string) {
            target.assertPending(attempt);
            if (!supervised || settled || accepted !== reportSha256 || fault !== "none" || !inherited || sent !== 1 || stoppedAt !== undefined ||
                runner.exitCode !== 0 || !worker.connected || now() >= origin + tMs ||
                !/^[a-f0-9]{64}$/.test(reportSha256)) throw new Error("Unverified managed delivery");
            settled = true;
            return attest(worker, { channel, job, candidate, id, started, generation, reportSha256,
              spec, origin, tMs, dMs });
          },
        };
      },
    };
  }
  return Object.assign(acquire, { until: origin + tMs });
}
