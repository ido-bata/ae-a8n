/**
 * The A-SAFETY gate for window ops (#366, #563,
 * `docs/gui-supervision-safety-gates.md` +
 * `specs/workspace-editing/spec.md` §5/§9/§13).
 *
 * The #563 class decision, recorded in the audit document: the
 * frame/state mutation ops — `move`, `resize`, `minimize`, `restore`,
 * `maximize` — are permitted on macOS for owned, census-attributed
 * surfaces, through exactly one vehicle: the compiled `window-ops`
 * helper's `act` (`AXUIElementSetAttributeValue` on the pid's
 * re-listed, identity-re-verified AX windows). The evidence is the
 * same chain the #358 panel decision relied on: the #357 PoC
 * (`docs/evidence/realhost-2026-11-27/panel-ax-vehicle-poc.json`)
 * completed resize/move/restore on a real ScriptUI palette of an
 * owned AE 2027 with AX/census/in-AE agreement, and the #534
 * `axPidScoped` attribution resolves `owned` even with an identical-
 * frame foreign twin running. None of the five ops activates the
 * app — they set window attributes only, so they do not take the
 * console session's foreground.
 *
 * Explicitly NOT cleared by this decision:
 *
 *   - `focus` — app activate + AXMain + AXFocused + AXRaise pulls the
 *     target app to the front of the console session. That is a
 *     foreground operation under the goal's bounded-foreground rule
 *     and needs its own authorization class, not a frame-op permit.
 *     The B-IME §5.3 focus-holder proof is implemented but the
 *     activation itself stays refused.
 *   - The `focusedOnly` resolution path — observe-class by
 *     construction (#406); the controller refuses mutations there
 *     structurally, independent of this gate.
 *   - Windows — every op reports `unsupported` before this gate is
 *     consulted.
 *   - Every other `mutate-gui` surface (workspace, input,
 *     context-menu, file-dialog, timeline) — each keeps its own
 *     fail-closed gate pending its own class decision.
 *
 * The permit below is the single flip point the audit document
 * names; the controller additionally refuses on its own when no gate
 * is wired at all, so constructing `WindowOpsController` directly
 * cannot bypass this policy by omission. Every permit still sits
 * behind the unchanged fail-closed layers: `attribution === "owned"`
 * required, GUI lease + audit, in-session identity re-verification,
 * and `indeterminate` on unknown outcome.
 */

import type { WindowOpsMutationGate, WindowOpsOp } from "./types.js";

/** The ops the #563 A-SAFETY decision cleared. */
const CLEARED_OPS: ReadonlySet<WindowOpsOp> = new Set([
  "move",
  "resize",
  "minimize",
  "restore",
  "maximize",
]);

/**
 * The production mutation gate for window ops. Permits the five
 * #563-cleared frame/state ops and refuses `focus` (and anything the
 * type ever grows into) fail-closed with the audit citation.
 */
export function windowOpsMutationGate(): WindowOpsMutationGate {
  return (op: WindowOpsOp) => {
    if (CLEARED_OPS.has(op)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        `window ${op} is outside the mutate-gui class the #563 A-SAFETY ` +
        "decision cleared (docs/gui-supervision-safety-gates.md): only " +
        "move/resize/minimize/restore/maximize through the direct-AX " +
        "window-ops vehicle are permitted; focus activates the app and " +
        "remains gated pending its own foreground-authorization " +
        "decision — observe the audit document before expecting this " +
        "to change",
    };
  };
}
