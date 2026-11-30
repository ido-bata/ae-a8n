/**
 * Independent capability axes (#507, specs/resilient-operation-control
 * §3.1, decisions.md §2.1).
 *
 * The durable document's `phase` answers "what is the session doing";
 * the axes answer "what can each capability prove right now". This
 * derivation is deliberately conservative: an axis reports `ok` only
 * where the document already carries fresh positive evidence, `unknown`
 * where no owner has wired the axis yet, and never upgrades a degraded
 * observation into a clean bill.
 */

import type {
  HostLevelState,
  SupervisionAxes,
  SupervisionAxis,
  SupervisionAxisName,
  SupervisionAxisState,
  SupervisionStateDoc,
} from "./types.js";
import { SUPERVISION_AXIS_NAMES } from "./types.js";

function axis(state: SupervisionAxisState, detail: string | null = null): SupervisionAxis {
  return { state, detail };
}

const UNWIRED = "axis owner not yet wired (IMPL-1 follow-up)";

function observationAxis(doc: SupervisionStateDoc): SupervisionAxis {
  switch (doc.observationHealth) {
    case "ok":
      return axis("ok");
    case "degraded":
      return axis("degraded", "probe reported degraded evidence");
    case "monitor-lost":
      return axis("unavailable", "monitor heartbeat is stale; observation cannot be trusted");
    case "unavailable":
      return axis("unavailable", "observation cannot run on this host/session right now");
  }
}

function processIdentityAxis(doc: SupervisionStateDoc): SupervisionAxis {
  const host: HostLevelState | undefined = doc.blocking?.host;
  switch (host) {
    case "process-gone":
      return axis("unavailable", "the target process is proven gone");
    case "not-responding":
    case "busy-suspected":
    case "gui-session-lost":
      return axis("degraded", `host state: ${host}`);
    case "unknown":
      return axis("unknown", "the probe could not determine host state");
    case "none":
    case undefined:
      // The probe answered and attributed windows (or an honest empty
      // set) to the target pid this tick: the process exists enough to
      // enumerate. Deeper identity proof stays with launch provenance.
      return axis("ok");
  }
}

function requestsOutcomesAxis(doc: SupervisionStateDoc): SupervisionAxis {
  const unknown = doc.pendingRequests.filter((request) => request.state === "unknown").length;
  const timedOut = doc.pendingRequests.filter((request) => request.state === "timed-out").length;
  if (unknown > 0) {
    return axis("degraded", `${unknown} request(s) have unproven outcomes and are never resent`);
  }
  if (timedOut > 0) {
    return axis("degraded", `${timedOut} request(s) timed out; late results are still reconciled`);
  }
  return axis("ok", doc.pendingRequests.length === 0 ? null : `${doc.pendingRequests.length} request(s) tracked`);
}

/**
 * Derive the full axis record for a document. Axes without an owner in
 * this layer report `unknown` — the record is complete but honest about
 * what is not yet wired.
 */
export function deriveSupervisionAxes(doc: SupervisionStateDoc): SupervisionAxes {
  const axes = {} as Record<SupervisionAxisName, SupervisionAxis>;
  for (const name of SUPERVISION_AXIS_NAMES) {
    axes[name] = axis("unknown", UNWIRED);
  }
  axes["process-identity"] = processIdentityAxis(doc);
  axes["observation"] = observationAxis(doc);
  axes["requests-outcomes"] = requestsOutcomesAxis(doc);
  return axes;
}
