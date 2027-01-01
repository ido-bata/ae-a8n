/**
 * Containment assessment for the execution boundary (#641 D03;
 * debug-execution hard-timeout contract, "Platform mechanisms"
 * table).
 *
 * The contract is explicit that containment must be *enforceable*,
 * not sampled: a finite smoke run does not certify non-escape, and a
 * process group / launchd label / PID inventory does not contain
 * setsid-, launchd- or XPC-detached descendants on macOS. This module
 * is the honest evaluator: given a platform and a route's declared
 * containment claim, it returns whether that claim can be enforced for
 * host-native GUI execution — and `unproven`/`none` means the route
 * stays BLOCKED, not that we try harder.
 *
 * What is enforced here vs. what is only declared:
 *
 *   - `process-group` on POSIX: contains ordinary children that stay
 *     in the group; does NOT contain setsid/daemonized/launchd-detached
 *     descendants. For headless CLI work that never forks detached
 *     helpers this may be admissible *for that scope only*; for
 *     host-native GUI it is never sufficient.
 *   - `cgroup-v2` (Linux/WSL): delegated cgroup with migration denied +
 *     `cgroup.kill` is the contract's preferred mechanism — enforceable
 *     in principle, still requires the route's qualification evidence.
 *   - `job-object` (Windows): KILL_ON_JOB_CLOSE + breakaway prevention
 *     is the contract's preferred mechanism — same caveat.
 *   - `qualified-isolated-executor` (macOS candidate): a task-owned VM
 *     or existing isolated executor with enforceable non-escape —
 *     admissible only with qualification evidence; a guest result does
 *     not certify host-desktop interaction.
 *   - `none` / `unknown`: never admissible for real-host routes.
 */

import type { RouteBackend, RouteContainment } from "./routes.js";

export type ContainmentVerdict =
  /** Platform match only; no process has been created or contained. */
  | "candidate"
  /** Partial containment — admissible only for the narrowed scope stated. */
  | "partial"
  /** Cannot be proven enforceable — route must stay BLOCKED. */
  | "unproven"
  /** Route spawns no OS process (fake host) — containment not applicable. */
  | "not-applicable";

export type ContainmentAssessment = {
  readonly verdict: ContainmentVerdict;
  /** What the verdict means for admission, in one sentence. */
  readonly detail: string;
};

/** Backends that cross into a real OS process or GUI surface. */
const PROCESS_BOUND: ReadonlySet<RouteBackend> = new Set([
  "ae-bridge",
  "cua-driver",
  "computer-use",
  "native-raw",
  "orchestrator",
]);

/**
 * Assess whether `containment` can be enforced for a route with
 * `backend` on `platform`. This answers "can the boundary hold", not
 * "is the route qualified" — qualification is the route record's job.
 */
export function assessContainment(
  platform: NodeJS.Platform,
  backend: RouteBackend,
  containment: RouteContainment,
): ContainmentAssessment {
  if (backend === "fake-host") {
    return {
      verdict: "not-applicable",
      detail: "fake host spawns no OS process; containment is not applicable",
    };
  }
  if (!PROCESS_BOUND.has(backend)) {
    return {
      verdict: "unproven",
      detail: `backend "${backend}" has no defined process boundary`,
    };
  }
  switch (containment) {
    case "none":
    case "unknown":
      return {
        verdict: "unproven",
        detail:
          `containment "${containment}" provides no non-escape boundary; ` +
          "detached helpers, launchd/XPC escape or controller death would go unenforced",
      };
    case "process-group":
      if (platform === "darwin") {
        return {
          verdict: "unproven",
          detail:
            "process groups do not contain setsid/launchd/XPC-detached " +
            "descendants on macOS — insufficient for host-native GUI routes",
        };
      }
      return {
        verdict: "partial",
        detail:
          "process groups contain ordinary children only; detached " +
          "descendants may escape — admissible only for scopes proven " +
          "not to spawn them",
      };
    case "cgroup-v2":
      return platform === "linux"
        ? {
            verdict: "candidate",
            detail:
              "delegated cgroup v2 with migration denied + cgroup.kill is " +
              "the contract's preferred Linux mechanism — enforcement still " +
              "requires the route's qualification evidence",
          }
        : {
            verdict: "unproven",
            detail: `cgroup v2 is not the native containment mechanism on ${platform}`,
          };
    case "job-object":
      return platform === "win32"
        ? {
            verdict: "candidate",
            detail:
              "Job Object with KILL_ON_JOB_CLOSE + breakaway prevention is " +
              "the contract's preferred Windows mechanism — enforcement " +
              "still requires the route's qualification evidence",
          }
        : {
            verdict: "unproven",
            detail: `Job Objects are not the native containment mechanism on ${platform}`,
          };
    case "qualified-isolated-executor":
      return {
        verdict: "partial",
        detail:
          "an existing qualified isolated executor (task-owned VM or " +
          "verified supervisor) may contain the population — admissible " +
          "only with qualification evidence, and a guest result never " +
          "certifies host-desktop interaction",
      };
  }
}
