/**
 * Unified operation contract (#507, specs/resilient-operation-control
 * §3.2, decisions.md §2.3).
 *
 * Every dispatched operation declares — before it runs — the facts a
 * consumer needs to decide what may happen next: what it is for, which
 * capabilities and transports it may use, its side-effect class, the
 * scope an UNKNOWN outcome blocks, the target it acts on, and its result
 * oracle and budgets.
 *
 * The contract is resolved, never guessed per call site: built-in host
 * methods resolve through `builtinCapabilityFor` (the same table the
 * handshake advertises) plus the retry classification in
 * `operation-policy.ts`; extension and unknown methods get the
 * conservative default — `unknown-side-effect`, `session` scope, no
 * advertised paths — because an operation nobody declared must never be
 * treated as safe.
 */

import { builtinCapabilityFor } from "../api/capabilities.js";
import {
  classifyOperationRetry,
  type OperationRetryClass,
} from "../driver/recover/operation-policy.js";

/**
 * What an UNKNOWN outcome of this operation blocks (decisions.md §2.3):
 *
 *   - `target` — only the target object may be partially mutated; reads
 *     against the same target may continue, unrelated operations may not
 *     assume the target's state.
 *   - `session` — the whole driver session's mutation surface is held:
 *     lifecycle, project and UI state may be inconsistent.
 *   - `shared-resource` — a resource outside the session (render output,
 *     files, shared prefs/profile) may be partially written; operations
 *     touching that resource are held until reconciled.
 */
export type EffectScope = "target" | "session" | "shared-resource";

/**
 * What may continue while this operation's outcome is UNKNOWN
 * (decisions.md §2.3, #507 AC). The verdict is typed so a consumer never
 * has to re-derive the rule from the scope string:
 *
 *   - `allow-same-target-reads` — the effect is confined to one target;
 *     reads against that same target may continue, everything else waits
 *     for reconciliation.
 *   - `hold-session-mutations` — session-scoped state may be inconsistent;
 *     mutations are held, reads may continue.
 *   - `hold-shared-resource-operations` — a resource outside the session
 *     may be partially written; operations touching shared resources are
 *     held until reconciled.
 *
 * The non-resend principle is unchanged: no verdict here ever authorizes
 * re-dispatching the UNKNOWN operation itself.
 */
export type UnknownContinuation =
  | "allow-same-target-reads"
  | "hold-session-mutations"
  | "hold-shared-resource-operations";

/** Resolve the UNKNOWN continuation verdict for an effect scope. */
export function unknownContinuationFor(scope: EffectScope): UnknownContinuation {
  switch (scope) {
    case "target":
      return "allow-same-target-reads";
    case "session":
      return "hold-session-mutations";
    case "shared-resource":
      return "hold-shared-resource-operations";
  }
}

/** Transports a built-in method can be delivered through. */
export type OperationPath =
  | "script-invocation"
  | "in-ae-dispatcher"
  | "native-channel";

export const BUILTIN_OPERATION_PATHS: readonly OperationPath[] = [
  "script-invocation",
  "in-ae-dispatcher",
  "native-channel",
];

export type OperationContract = {
  /** The dispatched method name. */
  readonly method: string;
  /** The semantic capability ID, when the method is a declared built-in. */
  readonly capabilityId: string | null;
  /** Declared permissions (`read`/`write`/`execute`), empty when undeclared. */
  readonly permissions: readonly string[];
  /** Side-effect class fixed before the outcome is read (#342 vocabulary). */
  readonly effectClass: OperationRetryClass;
  /** The scope an UNKNOWN outcome blocks. */
  readonly effectScope: EffectScope;
  /** Transports this operation may use; empty = no advertised path. */
  readonly candidatePaths: readonly OperationPath[];
  /**
   * The authoritative readback that proves the result, or null when no
   * oracle is declared. A null oracle means the operation's success is
   * only as proven as its result envelope — never upgraded by assumption.
   */
  readonly resultOracle: string | null;
};

/**
 * Methods whose UNKNOWN may leave a shared resource (render output files,
 * the render queue's external state) partially written.
 */
const SHARED_RESOURCE_METHODS: ReadonlySet<string> = new Set([
  "comp.renderFrame",
]);

/**
 * Session-lifecycle methods: an UNKNOWN here can leave project/session
 * state inconsistent well beyond the named target.
 */
const SESSION_SCOPE_METHODS: ReadonlySet<string> = new Set([
  "app.quit",
  "app.setEnvironment",
  "project.open",
  "project.close",
  "project.createComp",
]);

/**
 * Resolve the contract for a dispatched method. Pure; never throws.
 * Undeclared methods resolve to the conservative default.
 */
export function operationContract(method: string): OperationContract {
  const capability = builtinCapabilityFor(method);
  const effectClass = classifyOperationRetry(method);
  const declared = capability !== undefined;
  const effectScope: EffectScope =
    effectClass === "read-only"
      ? "target"
      : SHARED_RESOURCE_METHODS.has(method)
        ? "shared-resource"
        : SESSION_SCOPE_METHODS.has(method) || !declared
          ? "session"
          : "target";
  return {
    method,
    capabilityId: capability?.id ?? null,
    permissions: capability?.permissions ?? [],
    effectClass,
    effectScope,
    candidatePaths: declared ? BUILTIN_OPERATION_PATHS : [],
    resultOracle:
      effectClass === "read-only"
        ? "the result envelope is itself the authoritative readback"
        : null,
  };
}
