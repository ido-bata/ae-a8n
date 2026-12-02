# Real-host e2e — 2026-12-01 (issue #563, window-ops mutation gate)

Verification level: **verified on real host** for `move`/`resize`/`maximize`;
`minimize`/`restore` were attempted on real host and are recorded as
app-rejected (see below); `focus` verified to refuse at the gate.

## Environment

- Owned AE 2027 verify clone (`~/.ae-a8n-verify/Adobe After Effects 2027`),
  launched and closed by the PoC itself; no foreign AE touched.
- User's AE 2026 may run concurrently; census attribution
  (`axPidScoped`, #330/#534) kept every mutation scoped to the owned pid.

## What ran

`scripts/poc-windowops-e2e.mjs` (schema `a8n.poc-windowops-e2e/v1`) drives
the production path: `AfterEffects.launch` → `ae.windowOps(locator)` →
`ops.state()` → `move`/`resize`/`minimize`/`restore`/`maximize`/`focus`.

Locator note: AE 2027 vends its main window as `AXLayoutArea`/`AXDialog`
(project-name title), not `AXWindow` — the #548 main-window shape. Six
untitled `AXFloatingWindow` palettes are also present but are not
unambiguously locatable.

## Results (`windowops-e2e-563.json`, outcome `pass`)

| op | result |
| --- | --- |
| state | resolved, attribution `owned`, resolution `ax-windows` |
| move | `performed`, frame readback exact (80,99 → 160,159 → back) |
| resize | `performed`, frame readback exact (1026×644 → 616×386 → back) |
| minimize | vehicle failed: AX error -25205 applying minimize → `indeterminate` |
| restore | vehicle failed: AX error -25205 applying restore → `indeterminate` |
| maximize | `performed`, frame = display bounds (0,0,1710×1112), then reset to original frame (`matchesOriginal: true`) |
| focus | refused by `windowOpsMutationGate()` (`code: "refused"`) — foreground activation stays gated |

## Honest limitation

AE's only titled owned surface (the `AXDialog` main window) does not vend
`AXMiniaturized`; the helper's `AXUIElementSetAttributeValue` set is
rejected with AX error -25205 and the controller correctly reports
`indeterminate` (never resend). Untitled floating palettes cannot be
resolved unambiguously, so no locatable AE window currently supports
minimize/restore. The ops remain gate-cleared and implemented; the
capability table keeps them at `automated test` rather than claiming
real-host proof.

---

# Real-host e2e — 2026-12-01 (issue #509, timeline scrub input channel)

Verification level: **verified on real host** — a measured negative
result. `scripts/poc-timeline-scrub.mjs` (schema
`a8n.poc-timeline-scrub/v1`, evidence `timeline-scrub-509.json`,
outcome `mechanism-absent`) answers the spec's prime question — can a
posted mouse drag scrub AE's custom-drawn timeline — with a channel
matrix rather than a single attempt.

## Setup

Owned AE 2027 verify clone, `fixture.aep`, fresh 320×240/10s@30fps comp,
`comp.openInViewer()`. The Timeline dock cannot be resolved through AX
(System Events reports `no-root`, the #406-class gap), so the probe grid
covers the bottom 38% of the main window — the zone window-capture +
OCR places the ruler (`0s 02s 04s 06s`, `(30.00 fps)`) in — with every
probe point verified topmost-owned against the WindowServer census
before posting.

## Channel matrix (all on the owned instance, `comp.time` oracle +
window-capture pixel diff)

| channel | mouse click/drag | keyboard |
| --- | --- | --- |
| `cgSessionEventTap` | 10 bands × click+drag: `comp.time` Δ0, **0 pixel changes** | — |
| `cghidEventTap` | same grid: Δ0, 0 pixel changes | — |
| `CGEventPostToPid` | 10 bands × click+drag, incl. `--window` CGWindowID stamping of `kCGMouseEventWindowUnderMousePointer{,ThatCanHandleThisEvent}`: Δ0, **0 pixel changes** | Right/Left arrows after ruler click: Δ0, 0 pixel changes |
| `CGEventPostToPid` on **app-modal alert** | click at OK: **dismissed** (~1 s) | Return: **dismissed in 71 ms** |

The modal-dismissal controls were run as separate one-off probes against
`ae.showModalDialog` (`ui.alert`): PostToPid events DO have real effect —
but only inside AE's modal event path. Nothing posted reached the
main-window content: not a single probe changed one pixel of the window
capture, so the failure is input *delivery*, not timeline geometry,
focus, or the `comp.time` oracle.

## Consequence for #509

The B-IME mouse-drag vehicle (`src/timeline/gate.ts`, outstanding) cannot
be validated with any currently shipped channel. The next vehicle
candidate must be measured against this same pixel-diff + `comp.time`
matrix — e.g. an HID-level post that survives AE's event filtering, or a
non-pointer mechanism (AX action on the timeline, ExtendScript CTI set)
if the spec allows it.

## Visual-anchor resolver probe (#509, `visual-anchor-509.json`)

`scripts/poc-visual-anchor.mjs` measured the resolver's *visual anchor*
leg on the same owned-instance setup: `screencapture -l` of the parked
main window → tesseract TSV (jpn+eng, word boxes) → line candidates
mapped to **global display points** via `pixelButtonCandidates` (the
dialog-perception mapping; capture px → points at the measured 0.5
Retina scale) → per-candidate checks against the WindowServer census
(in-frame containment, topmost-at-center, window occlusion estimate).

Result (`outcome: anchors-resolve`):

- comp-name query → **ambiguous ×2** — the project-panel row and the
  viewer tab both carry the comp name; both candidates mapped inside
  the window and topmost-owned. The resolver reports ambiguity with
  both rects instead of collapsing — relative geometry (dock region)
  is the disambiguator, exactly as the spec requires.
- timeline/composition label queries → **absent** — AE's dock labels
  are not OCR-visible text on this host; the resolver must not guess.
- absent control → **absent** (correct negative).
- First run additionally measured `occlusion:"full"` — the PoC's own
  Terminal covered the parked frame; `screencapture -l` still read the
  backing store (OCR unaffected) while the census truthfully reported
  the cover. The PoC now parks at the first candidate frame whose
  census occlusion is not `full`.

Scope honesty: this proves the *observation→geometry* leg only. The
input vehicle remains mechanism-absent per the channel matrix above —
an anchor without a delivery channel still cannot actuate.

## Menu-channel probe (#509/#344, `menu-channel-509.json`)

`scripts/poc-menu-channel.mjs` tested the input channels #574 did NOT
cover, using a dialog-opening File-menu command (「別名で保存」/ Save As —
always modal, never data-mutating) with the ExtendScript bridge stall as
the delivery oracle. Three real-host runs; the committed JSON is the
third (cleanest preconditions, hardened oracle):

| channel | run1 | run3 (committed) |
| --- | --- | --- |
| **AX menu-bar press** (System Events `click` on the menu item, process targeted by unix id) | **dialogOpened+dismissed** | **dialogOpened+dismissed** (bridge modal-error ~4.4 s → Esc → recovered) |
| session-tap chord (Cmd+Shift+S via `input-post --tap session`) | no dialog | no dialog (bridge ok 143 ms) |
| hid-tap chord (`--tap hid`) | no dialog | no dialog |
| to-pid chord (`CGEventPostToPid`) | no dialog | no dialog |
| se-keystroke (`keystroke "s" using {cmd,shift}`) | — | no dialog |

Run 2 produced transient modal-blocking bridge errors on the chord
channels; with the hardened oracle (modal-error counts as a dialog
signal, modal-contaminated preconditions skip the channel) run 3 shows
all keyboard channels clean-negative — run 2's signals are attributed
to oracle noise/leftover state, not delivery.

**Finding: the menu bar is the one AX surface AE 2027 vends.** Content
AX remains non-vend (#406), but `menu bar item → menu → menu item` is
fully enumerable and `click` (AXPress) executes the command — a working,
public-API input channel for every menu-reachable operation (File /
Edit / Composition / Layer / Effect / Animation / View / Window /
Help), reproducible across runs.

Also measured: System Events `key code 53` (Esc) delivered to the owned
process dismissed the modal — SE keystroke works at dialog level.

Caveat on the keyboard negatives: Cmd+Shift+S is an *assumed* shortcut
for 「別名で保存」 (the menu enumeration does not expose
AXMenuItemCmdChar); if the chord is wrong, keyboard delivery is
unproven rather than disproven. AX menu press is unaffected — it needs
no shortcut.

This changes the #509/#344 picture: an `axpress`-class vehicle
(menu-path resolution → `AXUIElementPerformAction`) is a concrete,
spec-compatible candidate for menu-scoped GUI operations. Productization
(input ops channel + gates + audit) is the follow-up; this PoC proves
the mechanism reaches real AE.

## Menu-bar observe surface — field fidelity and the osascript ceiling (#509, #578, #580)

`scripts/poc-menu-observe.mjs` drives the product `ae.menuBar()`
observe surface (list / find / checkState) against owned AE 2027.
Evidence: `menu-observe-509.json`.

Two product defects were found and fixed on the way (#578, PR #579):

1. `LIST_MENU_BAR_SCRIPT` used `lines` as a variable — a suite term on
   macOS 27 — so every listing died with `-10006` before emitting a
   record. Renamed to `recs`.
2. The osascript timeout (60 s) was unreachable: the walk does
   per-attribute AX reads through osascript→System Events. Finder's
   ~300-item tree took ~36 s; AE's took minutes. Raised to 180 s.

Result on the fixed build: `list()` returned **11 menu bar items /
1212 items, truncated:false** with high field fidelity — enabled,
check, kind and shortcut populated 1212/1212; markChar populated only
where an item actually carries one (19). So the menu bar vends rich,
structured state — enough for W1 checkmark reads and shortcut display.

But `find()`/`checkState()` re-run the same listing internally and the
second call hit the 180 s kill (empty stderr). The osascript path is
structurally too slow at AE's menu-tree scale — the durable fix is a
compiled AXUIElement helper emitting the same `MB|`/`I|` protocol
(tracked as #580). Until then `list()` works once per ~3 min budget
and per-item lookups are impractical.

## menu-ax compiled helper — observe at usable latency (#580)

`scripts/isolated-session/menu-ax.swift` reads the same menu tree via
AXUIElement directly and emits the identical `MB|`/`I|` protocol, plus a
verify-then-`AXPress` `press` subcommand. Wired through
`ensureDarwinMenuHelper()` (content-hashed compile cache + vendored
`vendor/darwin-menu-helpers/menu-ax`) with osascript as fallback;
`MenuSeams.menuAxPath` selects the channel (`"menu-ax"` reported
honestly). Real host: 11 items / 1212 items in seconds, `find` resolves
`ファイル>別名で保存>別名で保存...` with shortcut `S:1`.

## Menu dispatch probes — AXPress and pointer both fail to dispatch (#509)

`poc-menu-invoke.mjs` (evidence `menu-invoke-509.json`): AXPress via
menu-ax, System Events `click`, and a chain-click variant all return
success verdicts in ~40–60 ms, but the Save-As command never opens a
dialog and toggle checkmarks never flip — **AE 2027 does not dispatch
menu commands from AXPress** (menus likely require real tracking mode).
This qualifies the earlier "AX menu press reaches AE" reading from
PR #577: the press is *accepted*, not necessarily *effective*.

`poc-menu-pointer.mjs` (evidence `menu-pointer-509.json`, this probe):
`input-mouse to-pid` posts CGEvents into the target pid's queue at the
live AX frame coordinates of the menu bar item and submenu items.
Result `partial` — the menubar click was delivered (`ok`) but the File
menu never entered tracking mode (all item frames stayed `w:0`), so no
submenu or leaf click was possible and no dialog opened. PostToPid
pointer events do not drive menu tracking either.

Anomaly worth re-verifying: during cleanup a leftover AE instance was
found with a `別名で保存` (Save As) dialog actually open — something
dispatched the command outside the probe windows (delayed AXPress
dispatch, an external actor, or a later activation). The invoke PoC's
negative verdict should be re-run with a window-census dialog check and
a post-activation wait before being treated as final.

## Correction — AXPress DOES dispatch; the negative verdict was an oracle defect (#509, PR #584)

The "both fail to dispatch" section above is superseded. `poc-menu-invoke.mjs`
was upgraded (WindowServer census for pid-owned new windows + 20s
bridge-stall poll + re-activate before press) after discovering the
Save-As panel does not stall ExtendScript — the original oracle could
not see the dialog. Re-run evidence:

- `menu-invoke-reverify-509.json` — `clicked` (64ms) → `別名で保存`
  dialog at +942ms (census new windowNumber).
- `menu-invoke-inactive-509.json` — same dispatch at +815ms with the
  target **non-frontmost** (Finder activated first): the vehicle needs
  no cursor, focus, or activation.
- `menu-invoke-gated-509.json` — production `ae.menuBar().invoke`
  e2e: cleared scope `ウィンドウ>オーディオ` invoked; `ファイル>…`
  refused by `menuInvokeGate()`.

Scoped A-SAFETY clearance recorded in `docs/gui-supervision-safety-gates.md`
§menu invoke: top-level menus コンポジション/レイヤー/エフェクト/
アニメーション/表示/ウィンドウ (ja+en) permitted; File/Edit/app-menu/
Help and unlisted titles refuse fail-closed.
