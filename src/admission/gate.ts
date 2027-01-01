/**
 * Route admission gate for the execution boundary (#641 D03).
 *
 * A record check alone cannot grant permission to launch a process.
 * The gate checks:
 *
 *   1. route record admission (`admitRoute`) — owner/scope/version/
 *      platform/qualification, fail-closed on anything missing;
 *   2. containment assessment (`assessContainment`) — the declared
 *      boundary must actually be enforceable for this backend+platform;
 *   3. quarantine — a residual or unverifiable closure on any attempt
 *      quarantines the gate; this local record cannot release the target.
 *
 * A process-backed route needs an executor that owns creation and
 * termination, not an admission result followed by an unrelated spawn.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { assessContainment, type ContainmentAssessment } from "./containment.js";
import { DeadlineEnforcer } from "./enforcer.js";
import {
  admitRoute,
  loadRouteRecord,
  type ExecutionRoute,
  type RouteRecord,
} from "./routes.js";

export type RouteResidual = "zero" | "present" | "unknown" | "not-applicable";

export class RouteAdmissionError extends Error {
  readonly routeId: string;
  readonly reason: string;
  readonly recovery = Object.freeze({ delivery: "not-sent", state: "not-required", reentry: "blocked" } as const);

  constructor(routeId: string, reason: string) {
    super(`debug route "${routeId}" refused before launch: ${reason}`);
    this.name = "RouteAdmissionError";
    this.routeId = routeId;
    this.reason = reason;
  }
}

export function refuseUncontainedMacHost(routeId: "ae-bridge-real-host" | "realhost-oracle-u4"): never {
  throw new RouteAdmissionError(
    routeId,
    "macOS: no pre-launch generation-bound delivery or enforceable containment of launchd/XPC work; no independent T/D closure (ADR-0012)",
  );
}

function refuseUnqualifiedWindowsHost(): never {
  throw new RouteAdmissionError(
    "ae-bridge-real-host",
    "Windows: AfterFX.exe -r cannot bind the first delivery to a Job-owned generation; dispatcher activation and independent closure unverified (#721)",
  );
}

export function assertBuiltinHostAdmission(): void {
  if (process.platform === "darwin") refuseUncontainedMacHost("ae-bridge-real-host");
  if (process.platform === "win32") refuseUnqualifiedWindowsHost();
}

/** Everything an admitted attempt needs, resolved once before launch. */
export type AdmittedRoute = {
  readonly route: ExecutionRoute;
  readonly containment: ContainmentAssessment;
};

export class RouteGate {
  readonly #record: RouteRecord;
  readonly #platform: NodeJS.Platform;
  #quarantineReason: string | undefined;

  constructor(record: RouteRecord, platform: NodeJS.Platform = process.platform) {
    this.#record = record;
    this.#platform = platform;
  }

  /** The gate over the shipped `.config/debug-routes.json` record. */
  static bundled(): RouteGate {
    const recordPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      ".config",
      "debug-routes.json",
    );
    return new RouteGate(loadRouteRecord(recordPath));
  }

  get quarantined(): string | undefined {
    return this.#quarantineReason;
  }

  /**
   * Throws RouteAdmissionError unless `routeId` is admitted for `owner`
   * on this platform AND its declared containment is enforceable.
   * Returns the resolved route + containment assessment on success.
   */
  admit(
    routeId: string,
    owner: string,
    backendVersion?: string,
  ): AdmittedRoute {
    if (this.#quarantineReason !== undefined) {
      throw new RouteAdmissionError(
        routeId,
        `attempt is quarantined: ${this.#quarantineReason}; reconcile before re-admission`,
      );
    }
    if (this.#platform === "darwin" &&
        (routeId === "ae-bridge-real-host" || routeId === "realhost-oracle-u4")) {
      return refuseUncontainedMacHost(routeId);
    }
    if (this.#platform === "win32" && routeId === "ae-bridge-real-host") {
      return refuseUnqualifiedWindowsHost();
    }
    const admission = admitRoute(this.#record, this.#platform, routeId, owner, backendVersion);
    if (!admission.admit) {
      throw new RouteAdmissionError(routeId, admission.reason);
    }
    const containment = assessContainment(
      this.#platform,
      admission.route.backend,
      admission.route.containment,
    );
    if (containment.verdict === "unproven") {
      throw new RouteAdmissionError(
        routeId,
        `containment not enforceable: ${containment.detail}`,
      );
    }
    // Bind the no-process exemption to the actual in-process entrypoint.
    // In particular, AfterFX.exe -r can forward to an existing instance
    // outside a Job Object even if the forwarding process is a member.
    const route = admission.route;
    if (route.id !== "runner-fake-host" || route.backend !== "fake-host" ||
        route.entrypoint !== "src/testing/" || route.owner !== "ae-a8n" ||
        route.containment !== "none" || route.allowlist.length !== 0) {
      throw new RouteAdmissionError(routeId, "no launch-bound executor for this workload");
    }
    return { route, containment };
  }

  /**
   * Arm the in-process timer (not independent launch enforcement). The
   * caller supplies the terminate effect (owned-population kill) and
   * residual probe (zero-membership verification); both are owned by
   * the execution boundary, never by target code.
   */
  armDeadline(
    effects: {
      readonly terminate: () => void | Promise<void>;
      readonly residual: () => Promise<"zero" | "present" | "unknown"> | "zero" | "present" | "unknown";
      readonly tMs: number;
      readonly dMs: number;
    },
  ): DeadlineEnforcer {
    return new DeadlineEnforcer({
      tMs: effects.tMs,
      dMs: effects.dMs,
      terminate: effects.terminate,
      residual: effects.residual,
    });
  }

  /**
   * Records the post-attempt closure outcome. "present" and "unknown"
   * residuals quarantine the gate; "zero" and "not-applicable" do not.
   * A "deadline-violation" or "cleanup-pending" enforcer outcome must be
   * fed here as "unknown" — the contract treats unverifiable closure as
   * a hard safety violation, never a pass.
   */
  recordClosure(routeId: string, residual: RouteResidual): void {
    if (residual === "present" || residual === "unknown") {
      this.#quarantineReason =
        `route "${routeId}" closed with residual=${residual} ` +
        "(owned population not proven zero)";
    }
  }

}
