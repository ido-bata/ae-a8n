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

## supervision-322-*.json — axSuspect startup grace, real host (#322 / PR #326)

`scripts/poc-supervision-startup-322.mjs` launches an owned AE 2027 and
samples `ae.supervisionState()` + `ae.guiState()` through the first
minutes of process life, checking the #322 latch: `blocked` while
`axSuspect` is true **inside** the 5-minute process-age grace. Three
runs; the early-launch AX-empty shape reproduced twice.

- **run1** (`supervision-322-run1.json` + raw `supervision.json` /
  `trace.jsonl`): pid 8935. axSuspect fired within ~1 min of launch
  (AX 0 windows vs WindowServer census 7) and the supervision evidence
  records `AX tree unserviceable but the process is within its 5min
  startup grace (#322); blocking evidence deferred` — phase stayed
  `running`/`degraded`, never `blocked`. ~76 s after launch the host
  exited on its own; supervision correctly entered `blocked` /
  `process-gone` (a true detection, not the latch). The PoC's
  in-memory samples were lost when the operator killed the hung
  wrapper, so the JSON is reconstructed from the session's durable
  trace — noted in the file.
- **run2** (`supervision-322-run2.json`): pid 11274. axSuspect=true on
  essentially every sample for the whole window (AX never vended
  windows while the app stayed non-frontmost). Phase stayed
  `running`/`degraded` for ~285 s of observation, then `blocked` at
  process age ≈345–370 s — **past** the 300 s grace. That is the
  designed fail-closed outcome for AX emptiness that persists beyond
  grace (PR #326 trade-off), annotated in the file's
  `postHocAnalysis`; zero in-grace blocked+suspect coincidences.
- **run3** (`supervision-322-run3.json`): same harness with corrected
  grace math (`processAgeMs` per sample) — see file for verdict.

Verification level: `verified on real host` for the grace mechanism —
both directions observed live: deferral inside grace, fail-closed
block after grace expiry, and correct `process-gone` blocking on real
host death.

## dialog-readings-462-modal.json — real modal dialog reading (#462 residual)

`scripts/poc-dialog-readings-462.mjs` + `scripts/fixtures/poc-462-modal-extension.mjs`:
a purpose-built host-script extension method (`poc.modal`) raises a
ScriptUI `Window("dialog")` on the owned instance, then
`ae.guiState({ readings: true })` runs while the modal persists.

- The modal WAS read: `surfaceId:"ax:1"`, `source:"ax"`,
  `modality:"modal"`, `confidence:"partial"`, title
  "Unexpected modal injected by poc-462" — the perception substrate
  captured a real modal dialog end-to-end. This instance was
  AX-visible; ScriptUI dialog AX-visibility varies per launch (the S3
  eval runs measured AX-empty trees), so the AX-invisible variant
  remains unreproduced — recorded in the file's `notes`.
- 8 surfaces total: 3 AX + 5 census-only `pixels` readings, matching
  the PR #565 union coverage.
- Supervision reported `quarantined` during the modal window — the
  #321 false-green invariant held on a real injected modal.
- Teardown: graceful `close` abandoned under the modal (expected —
  the script channel is wedged); `AfterEffects.terminate`
  (`terminate-owned-host` permit + force) ended pid 4672.

Verification level: `verified on real host` for modal-dialog reading
capture; the strictly-AX-invisible modal reading remains an open
reproduction gap (same status as before, now with a reusable harness).

## pixel-press-552-run{1,2}.json — ADR-0010 pixel press repro attempts (#552)

`scripts/poc-pixel-press-552.mjs` launches an owned AE 2027 WITHOUT the
frontmost/open activation dance (to keep the AX tree unserviceable),
waits for `axSuspect`, then fires `ae.showModalDialog` so the
timeout-recovery path must dismiss an auto-safe dialog.

- **run1** (pid 71305): AX populated immediately (`axWin=2`) — the
  AX-dead window did not reproduce. `ui.alert` was dismissed via the
  AX press path (`session.recover` outcome `dismissed`,
  `AXWindow/AXDialog "通知" [OK]`). Continuation check was flawed
  (`ae.call` is extension-methods-only) — fixed to `ae.version()`.
- **run2** (pid 61950): same — AX serviceable, AX-path dismissal,
  then `version()` = `27.0x78` proving post-recovery continuation.

Both runs are honest negatives for the PIXEL channel specifically:
the compound state (AX unserviceable AND auto-safe dialog frontmost)
did not occur. All pixel-press components remain individually
verified (PostToPid key delivery, census→OCR→classify→frontmost gate,
refused-fallback); the organic co-occurrence is the residual gap.
The harness is reusable for future attempts.

## dialog-readings-462-native.json — #462 strict AX-invisible variant attempt

`scripts/poc-dialog-readings-462.mjs --variant native` fires
`poc.modalNative` (ExtendScript `confirm()`). On AE 2027 / macOS
27.2.1 the dialog vendored **full AX** (`source:"ax"`, `confidence:
"high"`, buttons No/Yes readable, title `通知`) — the earlier
`AXWindow:<unobservable>` measurement does not reproduce here. The
reading pipeline captured it correctly and supervision stayed
`quarantined`/`degraded` (no false green); recovery refused the
unmeasured class verbatim (`A8N-SEC-001`, no press). The strict
AX-invisible modal variant remains unreproduced — recorded honestly
as `partial` with `non-ax-reading-source: FAIL`.

## drag-focus-yield-509.json — #509 Foreign Focus Yield 負例（drag channel）

`scripts/poc-drag-focus-yield.mjs`: owned AE 2027 で `project-item`
element-drag（100 segments × 70ms）を発火し、mid-flight（+3.5s）で
Finder を activate して front window を drag path 全体に resize。

- **abort**: segment 22/100 で topmost pid 66413（Finder、`ps` で実測確認）
  を検出し `DragDropError("indeterminate")` — "aborted mid-sequence …
  not the owned surface"。最後に検証済みの点で button release（contract 経路）
- **typed result**: code `indeterminate` + foreign pid/window number 入り message
- **無断再前面化 0**: drag 後の frontmost = **Finder**（AE は二度と前面化されない）
- **後続継続**: `project.comps()` readback が abort 後も応答（3 comps、順序不変）
- outcome `pass`（3/3 checks）、clean teardown

未カバー（正直な記録）: keystroke/IME の session-stream channel は
public `GlobalInputAuthorization` grant 未公開 + darwin `InputPoster`
に mouse channel なしのため public path から到達不可 — drag channel のみの実証。
