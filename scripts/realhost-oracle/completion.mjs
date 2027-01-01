import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function currentEpoch(root) {
  const { epoch } = JSON.parse(readFileSync(join(root, "execution.json"), "utf8"));
  if (typeof epoch !== "string" || !epoch) throw new Error("Missing execution epoch");
  return epoch;
}

// The result permits one independent observation. It is not the observation
// and never replaces the timeout that the caller received.
export async function observeAfterCompletion({
  root, epoch, id, name, pending, baseline, deadline, protocol, observe,
  now = () => performance.now(), wait = sleep, check = () => {},
}) {
  const file = `${id}.result.json`;
  if (typeof id !== "string" || !/^[\w-]+$/.test(id) || baseline.has(file) ||
      pending.length !== 1 || pending[0].id !== id ||
      pending[0].method !== "u4.slowComp" || pending[0].state !== "timed-out" ||
      !Number.isFinite(deadline)) {
    throw new Error("B UNKNOWN: no unique timed-out request");
  }
  const read = (...parts) => JSON.parse(readFileSync(join(root, ...parts), "utf8"));
  let reason = "completion deadline expired";
  while (now() < deadline) {
    await check(deadline);
    if (now() >= deadline) break;
    try {
      const result = protocol.parseRequestResult(read("outbox", file), id);
      const request = protocol.parseRequestEnvelope(read("inbox", `${id}.request.json`));
      if (request.id !== id || request.method !== "u4.slowComp" ||
          request.params.name !== name || request.session?.require !== true ||
          request.session.id !== epoch || currentEpoch(root) !== epoch) {
        throw new Error("request or generation mismatch");
      }
      if (!result.ok || result.result?.name !== name || result.result.execCount !== 1) {
        throw new Error("unconfirmed or duplicate execution");
      }
    } catch (error) {
      reason = error.message;
      const remaining = deadline - now();
      if (remaining > 0) await wait(Math.min(100, remaining));
      continue;
    }
    // Never retry the probe, even if its response is lost.
    if (now() >= deadline) break;
    return observe(deadline);
  }
  throw new Error(`B UNKNOWN: ${reason}`);
}
