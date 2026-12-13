/**
 * Operation contract vocabulary for the public GUI surface (#511,
 * specs/resilient-operation-control §3.2, decisions.md §2.7).
 *
 * The GUI lanes (`windowOps.*`, `menuBar.*`, `input.*`, `compView.*`,
 * `timeline.*`, `workspace.*`, `panels.*`, `projectDialog.*`,
 * `fileDialog.*`, `contextMenu.*`, `record.*`, `renderQueue.*`,
 * `effectControls.*`, `dockedPane.*`, `guiState`) do not cross the
 * ExtendScript bridge, so they never produce a request-ledger `unknown`
 * record — but they DO mutate the same AE session state a held UNKNOWN
 * may have left inconsistent. This registry is the contract half of
 * that fact: it names which telemetry op strings are mutations and the
 * effect scope an UNKNOWN outcome holds them under.
 *
 * Classification follows the modules' own annotations — every listed op
 * is documented `mutate-gui` in its `src/api/` module. Ops absent from
 * the registry are observe-class by that same documentation and are
 * never held (the spec's reconcile reads must stay possible while a
 * hold stands). When a module's annotation and this table disagree,
 * the table is wrong — keep them in sync.
 *
 * Scope is uniformly `session`: a GUI mutation touches window, menu,
 * panel, dialog or view state that belongs to the whole driver session,
 * not to one addressable target. The driver's coverage rule then holds
 * every GUI mutation while any `session`- or `target`-scoped UNKNOWN
 * stands — the conservative reading, matching how undeclared bridge
 * methods already resolve.
 */

import { INPUT_OPERATION_GATES, type InputOperationKind } from "../input/types.js";
import type { EffectScope } from "./contract.js";

/**
 * Telemetry op names (`observeOp` first argument) that mutate AE GUI or
 * session state. Read ops are deliberately absent — see the module
 * docstring for the sync rule.
 */
export const GUI_MUTATION_OPS: ReadonlyMap<string, EffectScope> = new Map([
  // Comp view: pan/zoom write view state inside the comp viewer.
  ["compView.pan", "session"],
  ["compView.zoom", "session"],
  // Drag-drop: both request kinds post a press→move→release segment
  // sequence — the strongest GUI mutation in the surface.
  ["dragDrop.file-drop", "session"],
  ["dragDrop.element-drag", "session"],
  // Context menu: opening the menu and invoking an item both mutate.
  ["contextMenu.open", "session"],
  ["contextMenu.invokeItem", "session"],
  // Effect controls: fold state and parameter commits are mutations.
  ["effectControls.setFolded", "session"],
  ["effectControls.setParameter", "session"],
  // File dialog legs that answer or dismiss the dialog.
  ["fileDialog.cancel", "session"],
  ["fileDialog.confirm", "session"],
  ["fileDialog.enterFilename", "session"],
  // Menu bar invocation.
  ["menuBar.invoke", "session"],
  // Panel resize/restore (the op string is `panel.*`, singular).
  ["panel.resize", "session"],
  ["panel.restore", "session"],
  // Project dialog: every leg is documented mutate-gui.
  ["projectDialog.cancelDialog", "session"],
  ["projectDialog.openProject", "session"],
  ["projectDialog.roundTrip", "session"],
  ["projectDialog.saveProjectAs", "session"],
  // Session recording toggle.
  ["record.start", "session"],
  ["record.stop", "session"],
  // Render queue mutation via the GUI path.
  ["renderQueue.addViaMenu", "session"],
  // Timeline calibration/scrub/selection/navigation write view+selection state.
  ["timeline.calibrateRuler", "session"],
  ["timeline.navigateToKeyframe", "session"],
  ["timeline.scrub", "session"],
  ["timeline.selectRow", "session"],
  // Window operations: every documented mutate-gui member.
  ["windowOps.focus", "session"],
  ["windowOps.maximize", "session"],
  ["windowOps.minimize", "session"],
  ["windowOps.move", "session"],
  ["windowOps.resize", "session"],
  ["windowOps.restore", "session"],
  // Workspace switching/arranging.
  ["workspace.arrange", "session"],
  ["workspace.switchTo", "session"],
]);

/**
 * The effect scope a GUI telemetry op mutates under, or null when the op
 * is observe-class (or unknown to this registry — callers must not
 * treat "absent" as mutation; the registry is the declared surface).
 *
 * Two op families are dynamic and resolve through their own gate
 * tables rather than static entries:
 *
 * - `input.<kind>` — the kind is an `InputOperationKind`; the op is a
 *   mutation exactly when `INPUT_OPERATION_GATES[kind].class` is not
 *   `observe`. `input.identify` and the observe kinds stay unheld.
 * - `dragDrop.<kind>` is enumerated statically above because the kind
 *   set is closed (`file-drop`, `element-drag`).
 */
export function guiMutationScope(op: string): EffectScope | null {
  const staticScope = GUI_MUTATION_OPS.get(op);
  if (staticScope !== undefined) {
    return staticScope;
  }
  if (op.startsWith("input.")) {
    const kind = op.slice("input.".length) as InputOperationKind;
    const gate = INPUT_OPERATION_GATES[kind];
    return gate !== undefined && gate.class !== "observe" ? "session" : null;
  }
  return null;
}
