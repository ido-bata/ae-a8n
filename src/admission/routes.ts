/**
 * Debug-route records for the execution boundary (#641 D03, continuing
 * #636; contract: aude-skills `debug-execution` hard-timeout reference).
 *
 * A route record is the machine-readable declaration the admission gate
 * enforces *before* anything launches: which entrypoint, which backend
 * and version, which owner and scope, which containment is actually
 * enforced, which monotonic deadlines apply, and what evidence qualifies
 * it. The record is data, not enforcement — `admitRoute` fails closed on
 * missing, unknown or unqualified entries, and the enforcer/containment
 * modules enforce what the record claims.
 *
 * Honest-scoping rule carried from the contract: a route is qualified
 * only for the containment it declares. macOS has no unprivileged
 * Job-Object/cgroup equivalent — a process group does NOT contain
 * setsid/launchd/XPC-detached descendants, so every host-native GUI
 * route in this repository currently records `containment: "none"` and
 * stays unqualified until an enforceable bounded boundary is proven.
 */

import { readFileSync } from "node:fs";

export type RouteQualification = "qualified" | "unqualified" | "unknown";

/** Which execution boundary a route crosses. */
export type RouteBackend =
  /** In-repo fake host — no OS process, no admission needed. */
  | "fake-host"
  /** Product bridge transport to a real After Effects process. */
  | "ae-bridge"
  /** Cua Driver semantic backend (#637 provider). */
  | "cua-driver"
  /** agent-desktop or another approved Computer Use backend. */
  | "computer-use"
  /** Raw native surface: AX/CGEvent/HID/ScreenCapture/swift helpers. */
  | "native-raw"
  /** Watcher/orchestrator that can transition into a real-host route. */
  | "orchestrator";

/**
 * What the route's containment actually prevents, stated without
 * inflation. `"none"` means no non-escape boundary exists — the honest
 * macOS host-native default until a qualified isolated executor is
 * proven.
 */
export type RouteContainment =
  | "none"
  | "process-group"
  | "cgroup-v2"
  | "job-object"
  | "qualified-isolated-executor"
  | "unknown";

export type ExecutionRoute = {
  readonly id: string;
  /** Platforms this route applies to; "any" matches every platform. */
  readonly platform: NodeJS.Platform | "any";
  readonly backend: RouteBackend;
  /** Backend/tool version the qualification is bound to; "any" when unbound. */
  readonly version: string;
  /** Code entrypoint that performs the admitted execution. */
  readonly entrypoint: string;
  /** Owner identity allowed to admit this route (repo/session scope). */
  readonly owner: string;
  /** Capabilities the route may exercise; empty means none admitted. */
  readonly scope: readonly string[];
  /** Exact command/argv shapes admitted; empty means no raw command route. */
  readonly allowlist: readonly string[];
  readonly containment: RouteContainment;
  /** Monotonic deadline semantics: execution budget T and final deadline D (T <= D). */
  readonly deadline: string;
  /** Project-local output root the route may write. */
  readonly tmpRoot: string;
  /** Expected postcondition the route must verify. */
  readonly postcondition: string;
  /** Qualification evidence reference (tests, real-host runs, issues). */
  readonly evidence: string;
  readonly qualification: RouteQualification;
  /** Why the route is not qualified; required when not "qualified". */
  readonly blockedReason?: string;
};

export type RouteRecord = {
  readonly version: 1;
  readonly routes: readonly ExecutionRoute[];
};

export type RouteAdmission =
  | { readonly admit: true; readonly route: ExecutionRoute }
  | { readonly admit: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const QUALIFICATIONS: readonly RouteQualification[] = [
  "qualified",
  "unqualified",
  "unknown",
];

const BACKENDS: readonly RouteBackend[] = [
  "fake-host",
  "ae-bridge",
  "cua-driver",
  "computer-use",
  "native-raw",
  "orchestrator",
];

const CONTAINMENTS: readonly RouteContainment[] = [
  "none",
  "process-group",
  "cgroup-v2",
  "job-object",
  "qualified-isolated-executor",
  "unknown",
];

function stringArray(value: unknown, field: string, id: string): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`route ${id}: ${field} must be an array of strings`);
  }
  return value as readonly string[];
}

/** Parses and validates a route record; throws on malformed input. */
export function parseRouteRecord(raw: string): RouteRecord {
  const json: unknown = JSON.parse(raw);
  if (!isRecord(json) || json["version"] !== 1 || !Array.isArray(json["routes"])) {
    throw new Error("route record must be {version: 1, routes: [...]}");
  }
  const routes: ExecutionRoute[] = [];
  for (const entry of json["routes"]) {
    const ownerField = isRecord(entry)
      ? (entry["owner"] ?? entry["ownership"])
      : undefined;
    if (
      !isRecord(entry) ||
      typeof entry["id"] !== "string" ||
      typeof entry["entrypoint"] !== "string" ||
      typeof entry["containment"] !== "string" ||
      typeof entry["deadline"] !== "string" ||
      typeof ownerField !== "string" ||
      typeof entry["evidence"] !== "string" ||
      typeof entry["qualification"] !== "string" ||
      !QUALIFICATIONS.includes(entry["qualification"] as RouteQualification) ||
      typeof entry["backend"] !== "string" ||
      !BACKENDS.includes(entry["backend"] as RouteBackend) ||
      typeof entry["version"] !== "string" ||
      !CONTAINMENTS.includes(entry["containment"] as RouteContainment)
    ) {
      throw new Error("route record contains a malformed route entry");
    }
    const platform = entry["platform"];
    if (platform !== "any" && typeof platform !== "string") {
      throw new Error(`route ${String(entry["id"])}: platform must be a string or "any"`);
    }
    const id = entry["id"];
    routes.push({
      id,
      platform: platform as ExecutionRoute["platform"],
      backend: entry["backend"] as RouteBackend,
      version: entry["version"],
      entrypoint: entry["entrypoint"],
      owner: (entry["owner"] ?? entry["ownership"]) as string,
      scope: stringArray(entry["scope"], "scope", id),
      allowlist: stringArray(entry["allowlist"], "allowlist", id),
      containment: entry["containment"] as RouteContainment,
      deadline: entry["deadline"],
      tmpRoot: typeof entry["tmpRoot"] === "string" ? entry["tmpRoot"] : ".tmp",
      postcondition:
        typeof entry["postcondition"] === "string" ? entry["postcondition"] : "",
      evidence: entry["evidence"],
      qualification: entry["qualification"] as RouteQualification,
      ...(typeof entry["blockedReason"] === "string"
        ? { blockedReason: entry["blockedReason"] }
        : {}),
    });
  }
  return { version: 1, routes };
}

export function loadRouteRecord(path: string): RouteRecord {
  return parseRouteRecord(readFileSync(path, "utf8"));
}

/**
 * Decides whether `routeId` may execute on `platform` for `owner`.
 * Fails closed: a missing route, an owner mismatch, an
 * "unknown"/"unqualified" qualification, a platform mismatch, or a
 * backend version mismatch all refuse before anything is launched.
 * `backendVersion` is the actually-installed backend version; pass
 * `undefined` when the backend cannot report one — a version-bound
 * route then refuses rather than assume.
 */
export function admitRoute(
  record: RouteRecord,
  platform: NodeJS.Platform,
  routeId: string,
  owner: string,
  backendVersion?: string,
): RouteAdmission {
  const route = record.routes.find((entry) => entry.id === routeId);
  if (route === undefined) {
    return {
      admit: false,
      reason: `no route record entry for "${routeId}"`,
    };
  }
  if (route.platform !== "any" && route.platform !== platform) {
    return {
      admit: false,
      reason: `route "${routeId}" does not apply to platform ${platform}`,
    };
  }
  if (route.owner !== owner) {
    return {
      admit: false,
      reason:
        `route "${routeId}" is owned by "${route.owner}", not "${owner}" — ` +
        "route records are owner/scope-bound",
    };
  }
  if (route.version !== "any") {
    if (backendVersion === undefined) {
      return {
        admit: false,
        reason:
          `route "${routeId}" is bound to backend version ${route.version} ` +
          "but the backend reported no version",
      };
    }
    if (backendVersion !== route.version) {
      return {
        admit: false,
        reason:
          `route "${routeId}" is qualified for backend ${route.version}, ` +
          `installed is ${backendVersion} — requalification required`,
      };
    }
  }
  if (route.qualification !== "qualified") {
    return {
      admit: false,
      reason:
        `route "${routeId}" is ${route.qualification}` +
        (route.blockedReason === undefined ? "" : `: ${route.blockedReason}`),
    };
  }
  return { admit: true, route };
}
