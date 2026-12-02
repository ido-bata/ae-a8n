/**
 * The A-SAFETY gate for menu invoke (#360,
 * `docs/gui-supervision-safety-gates.md` +
 * `specs/workspace-editing/spec.md` §13).
 *
 * Menu invoke is a `mutate-gui` class. The audit cleared exactly one GUI
 * mutation — the macOS `ae-a8n ui.alert` press — and the workspace spec
 * keeps every `mutate-gui` op behind the lease+audit+gate chain pending
 * A-SAFETY clearance.
 *
 * #509 class decision (recorded in docs/gui-supervision-safety-gates.md
 * §menu invoke): real-host evidence proved the vehicle end-to-end —
 * the compiled `menu-ax` helper's verify-then-`AXPress` dispatches real
 * commands on owned AE 2027 (Save-As dialog at +942 ms, and again at
 * +815 ms with the target INACTIVE — the press needs no foreground).
 * Clearance is scoped by top-level menu: editing/workspace/view menus
 * are permitted; File/Edit/app-menu/Help and any unlisted title refuse
 * fail-closed (unknown locales included). The observe surface
 * (enumerate, checkmark readback) stays gate-independent.
 *
 * This function is the single flip point: when the audit clears
 * another menu-invoke class, the permit is added here — not ad-hoc at
 * call sites. The controller additionally refuses on its own when no
 * gate is wired at all, so constructing `MenuController` directly
 * cannot bypass this policy by omission.
 */

import type { MenuMutationGate } from "./controller.js";

/**
 * Top-level menu titles whose invoke class the #509 A-SAFETY decision
 * cleared, per observed locale. `titles[0]` of the resolved path is the
 * menu bar item title — localized, so both the Japanese and English
 * labels are listed. Anything absent refuses: a new locale or a menu
 * outside the cleared scopes needs its own class decision, never a
 * silent pass.
 *
 * Deliberately excluded:
 * - app menu (`Apple` / `After Effects`) — contains Quit.
 * - `ファイル` / `File` — save/close/revert plus import/export
 *   (filesystem mutation, a different class).
 * - `編集` / `Edit` — cut/copy/paste/clear: clipboard shared state and
 *   destructive clears need their own review.
 * - `ヘルプ` / `Help` — no cleared consumer need.
 */
const CLEARED_TOP_MENUS: ReadonlySet<string> = new Set([
  // ja (observed on AE 2027, menu-observe-509.json)
  "コンポジション",
  "レイヤー",
  "エフェクト",
  "アニメーション",
  "表示",
  "ウィンドウ",
  // en
  "Composition",
  "Layer",
  "Effect",
  "Animation",
  "View",
  "Window",
]);

/**
 * The production mutation gate for menu invoke. Permits only items
 * whose resolved top-level menu is in the cleared set; every other
 * path refuses with the governing documents cited.
 */
export function menuInvokeGate(): MenuMutationGate {
  return (_op, ctx) => {
    const top = ctx?.titles?.[0];
    if (top !== undefined && CLEARED_TOP_MENUS.has(top)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        "menu invoke outside the cleared scopes: the #509 A-SAFETY " +
        "decision (docs/gui-supervision-safety-gates.md §menu invoke) " +
        `permits only ${[...CLEARED_TOP_MENUS].join("/")} top-level menus ` +
        `(resolved top menu: ${top === undefined ? "unresolved" : JSON.stringify(top)}); ` +
        "File/Edit/app-menu/Help and unlisted locales stay gated pending " +
        "their own class decision",
    };
  };
}
