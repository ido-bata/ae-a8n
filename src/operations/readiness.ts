/**
 * Per-path readiness decomposition (#508, resilient-operation-control
 * §3.3/FR-05, decisions.md §2.4).
 *
 * Launch readiness is not one boolean. It is five independently provable
 * stages, and a GUI-free operation must reach readiness without any
 * window ever appearing:
 *
 *   - `process-identity` — the pid/start-time/install the transport
 *     launched or attached is proven.
 *   - `gui-observation` — the target's GUI surface is observable. This is
 *     NEVER a launch gate: supervision observes independently, and a
 *     headless or still-drawing target must still answer ExtendScript.
 *   - `bootstrap-injection` — conditions for the FIRST script injection:
 *     on script-invocation the ExtendScript plugin image must be mapped
 *     (the #487/#495 gate); transports that deliver by file drop have no
 *     such condition and record `not-required`.
 *   - `transport-handshake` — the transport's handler answered within
 *     its deadline. PoC-B (#495) established this — not map state — is
 *     the readiness proof: `DoScriptFile` fired 0.5–4.7s after `open`
 *     succeeded 4/4 because AE's event queue holds the call until the
 *     handler registers.
 *   - `workload-prerequisite` — transport-specific preconditions beyond
 *     injection (the in-AE dispatcher's fresh heartbeat, an activated
 *     profile). Script-invocation has none.
 *
 * `map=loaded` alone is never readiness: the vmmap probe is one input to
 * `bootstrap-injection`, and only a handler response completes
 * `transport-handshake`.
 */

import type { OperationPath } from "./contract.js";

export type ReadinessStage =
  | "process-identity"
  | "gui-observation"
  | "bootstrap-injection"
  | "transport-handshake"
  | "workload-prerequisite";

export const READINESS_STAGES: readonly ReadinessStage[] = [
  "process-identity",
  "gui-observation",
  "bootstrap-injection",
  "transport-handshake",
  "workload-prerequisite",
];

/**
 * What a stage proved at launch. `not-required` is an honest answer —
 * the stage does not apply to this path — and is distinct from
 * `unproven`, which means the stage applies but evidence is missing.
 */
export type ReadinessStageStatus =
  | "reached"
  | "not-required"
  | "unproven"
  | "failed";

export type ReadinessStageRecord = {
  readonly stage: ReadinessStage;
  readonly status: ReadinessStageStatus;
  readonly durationMs: number;
  /** Short evidence note (never a substitute for the trace step timings). */
  readonly detail?: string;
};

/**
 * The declared profile of one delivery path (decisions.md §2.4).
 * Numbers are the PoC-D (#498) real-host measurements on macOS:
 * script-invocation p50 ≈ 184ms per call and cannot survive a blocked AE
 * main thread; the in-AE dispatcher p50 ≈ 313ms, tolerates main-thread
 * blocking, and is the path for long-running monitoring. Budgets are
 * per-stage ceilings, not targets — the session's configured
 * `readinessTimeoutMs` remains the outer bound.
 */
export type TransportPathProfile = {
  readonly path: OperationPath;
  /** Measured round-trip p50 on the real host, or null when unmeasured. */
  readonly measuredRttP50Ms: number | null;
  /** True when the path keeps answering while the AE main thread blocks. */
  readonly blockResistant: boolean;
  /**
   * The role decisions.md §2.4 assigns: `default` for ordinary
   * operations, `block-resistant` for waits that must outlive a modal,
   * `monitoring` for long-lived observation channels.
   */
  readonly role: "default" | "block-resistant" | "monitoring";
  /** Per-stage deadline ceilings in ms; absent = outer budget applies. */
  readonly stageBudgetsMs: Partial<Record<ReadinessStage, number>>;
};

export const TRANSPORT_PATH_PROFILES: readonly TransportPathProfile[] = [
  {
    path: "script-invocation",
    measuredRttP50Ms: 184,
    blockResistant: false,
    role: "default",
    stageBudgetsMs: {
      // PoC-B: plugin image maps seconds before the handler answers;
      // the outer readiness budget covers the whole cold start.
      "bootstrap-injection": 60_000,
      "transport-handshake": 10_000,
    },
  },
  {
    path: "in-ae-dispatcher",
    measuredRttP50Ms: 313,
    blockResistant: true,
    role: "block-resistant",
    stageBudgetsMs: {
      // The dispatcher answers from AE's own task scheduler; its
      // prerequisite is a fresh heartbeat, not an ExtendScript reply.
      "workload-prerequisite": 30_000,
      "transport-handshake": 10_000,
    },
  },
  {
    // Declared for contract completeness; no native-channel transport is
    // wired yet, so every measurement stays null — unproven, not zero.
    path: "native-channel",
    measuredRttP50Ms: null,
    blockResistant: false,
    role: "default",
    stageBudgetsMs: {},
  },
];

/** Transport `kind` values map onto contract paths one-to-one today. */
const TRANSPORT_KIND_TO_PATH: Readonly<Record<string, OperationPath>> = {
  "script-invocation": "script-invocation",
  "in-ae-dispatcher": "in-ae-dispatcher",
  "native-channel": "native-channel",
};

/** Resolve the path profile for a transport kind; unknown kinds get none. */
export function transportPathProfile(
  transportKind: string,
): TransportPathProfile | null {
  const path = TRANSPORT_KIND_TO_PATH[transportKind];
  if (path === undefined) {
    return null;
  }
  return TRANSPORT_PATH_PROFILES.find((profile) => profile.path === path) ?? null;
}

/** The stage budget a path declares, or null when the outer budget rules. */
export function stageBudgetMs(
  profile: TransportPathProfile | null,
  stage: ReadinessStage,
): number | null {
  return profile?.stageBudgetsMs[stage] ?? null;
}
