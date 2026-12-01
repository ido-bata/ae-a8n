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
