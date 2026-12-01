# Real-host evidence — 2026-12-02

Owned AE 2027 (`~/.ae-a8n-verify/` clone) on the release-0-7-0 working
tree. All runs launch their own instance and close it with
`unsavedChanges: "discard"`; postflight census is clean.

## workspace-switch-509.json — W1 workspace switch e2e (#363/#509)

`scripts/poc-workspace-switch.mjs` drives the production
`ae.workspace()` surface end-to-end:

- `observe()` resolved active-workspace identity `デフォルト` through
  the **Japanese** menu path (`ウィンドウ > ワークスペース`, AX path
  `[10,1,7]`) — the declared `DEFAULT_WORKSPACE_MENU_PATHS` candidates
  resolved by observed title, no coordinate fallback.
- `listWorkspaces()` enumerated 19+ leaf entries; only `デフォルト`
  reported `check:"checked"` (others `unknown` — mark char unreadable,
  reported honestly, not guessed).
- `arrange` refused `unsupported` before the gate (no drag vehicle) —
  the production refusal path is intact.
- `switchTo("すべてのパネル")` → **pass**: `checkConfirmed: true`,
  `activeAfter` resolved to `すべてのパネル`, `framesChanged: true`
  (panel frames actually moved — the layout switched), invoke+poll
  completed in ~1.2s. `xmlChanged: []` — AE did not rewrite the
  workspace XML store during the switch window (honest null result;
  the menu checkmark is the identity oracle per spec §5).
- `persisted: false` on all entries — the workspace-XML name lookup
  found no corroborating records for this install; identity rests on
  the checkmark alone, as designed.

Verification level: `verified on real host` for `switchWorkspace`
(single switch direction proven; arrange remains `unsupported`,
restore fidelity unproven).

## ae-test-consumer-rc/ — consumer real-host verification (#511 / G5)

ae-test `release/1.3.0` built from source with its ae-a8n dep swapped
to the RC tarball (`release-0-7-0` @ `428920e`, sha256 `31619f55…`)
ran its own `real-host/smoke.spec.mjs` against the owned AE 2027
verify clone: **pass ×2** (snapshot record 18.2 s, compare 9.2 s),
clean teardown. See `ae-test-consumer-rc/README.md`.
