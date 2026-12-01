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
