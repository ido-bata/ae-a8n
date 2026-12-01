/**
 * The A-SAFETY gate for workspace mutations (#363,
 * `docs/gui-supervision-safety-gates.md` +
 * `specs/workspace-editing/spec.md` §13).
 *
 * Workspace switch rides the menu-invoke vehicle: the A-SAFETY audit's
 * #509 class decision cleared `ae.menuBar().invoke` for the top-level
 * menus Composition/Layer/Effect/Animation/View/Window (ja+en observed
 * titles) via the menu-ax `AXPress` channel, proven dispatching on real
 * host with the target inactive. The Workspace submenu lives under
 * Window/ウィンドウ, inside that cleared scope, and the op's postcondition
 * is the menu checkmark — the same observable the vehicle was proven
 * against. `switch` is therefore permitted.
 *
 * `arrange` stays refused: its vehicle is a CGEvent panel drag, which has
 * no A-SAFETY clearance and no production implementation
 * (`WorkspaceSurfaceOps.drag` is deliberately absent).
 *
 * This function is the single flip point: further workspace mutation
 * classes are added here — not ad-hoc at call sites. The controller
 * additionally refuses on its own when no gate is wired at all, so
 * constructing `WorkspaceController` directly cannot bypass this policy
 * by omission. The observe surface (`observe`, `listWorkspaces`,
 * `verifyRestore`) is gate-independent by design.
 */

import type { WorkspaceMutationGate } from "./types.js";

/**
 * The production mutation gate for `ae.workspace()`: permits `switch`
 * (cleared menu-invoke class, Window/ウィンドウ allowlist) and refuses
 * `arrange` (drag vehicle ungated and unimplemented).
 */
export function workspaceMutationGate(): WorkspaceMutationGate {
  return (op) => {
    if (op === "switch") {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        "workspace arrange is a mutate-gui class whose vehicle is a " +
        "CGEvent panel drag — no production drag exists for workspace " +
        "panels and the A-SAFETY audit " +
        "(docs/gui-supervision-safety-gates.md) has cleared no drag class " +
        "here; observe, listWorkspaces, verifyRestore and switch remain " +
        "available",
    };
  };
}
