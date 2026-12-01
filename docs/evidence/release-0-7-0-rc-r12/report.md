# RC attempt-12 — full scenario-matrix re-run on the post-#548 freeze

Candidate: `6af4767cfe42ef628d4bd51d1d40b6651d4b366d` (`origin/release-0-7-0` merge of PR #548), tarball sha256 `8bd4227fc99d1b495c0bdd45c159d2db685df6d5fa520afea97bb563f99e3096`, packed consumer `/tmp/rc-r12-consumer`.

This freeze adds #543 (prebuilt darwin window-ops helpers in the package, #542), #546 (supervision phase emission for terminal recovery outcomes, #544), #545 (CEPHtmlEngine/CSXS diagnostics, #336), and #548 (app main window no longer classified as a blocking dialog, #547).

## Headline results vs attempt-10

| scenario | r10 verdict | r12 verdict | delta |
|---|---|---|---|
| RC-S1 streak | pass 10/10 | **pass 10/10** (`r12-s1-01..10`, ~16–30s each) | the r11 main-window false-positive (~60% fast-fail) is gone; #548 verified on real host |
| RC-S2 crash→rebuild | fail (crash-repair modal, #510) | **pass** (`r12-s2p`, two-phase) | SIGKILL → `blocked/process-gone` → lease expiry → `AfterEffects.rebuild` → resumed → fixture re-opened → clean teardown. Two earlier `fail` rows are the known single-process lease limitation (`s2-crash-rebuild.mjs`, same as r9) — the two-phase path is the designed contract |
| RC-S3 expected modal | fail (collateral) | fail | launch clean; `ui.alert` modal **detected and classified** (supervision `blocked` + window detail) but expected-modal press is refused on the console session by design — needs the isolated-session environment |
| RC-S4 human modal | blocked + fail | fail ×5 | `r12-s4` reached the save prompt and classified it `after-effects-unsaved-changes`/`human-required` — but recovery refused (console session) left phase `blocked`; escalated by #550 in attempt-13 (see rc-r13). Other attempts hit the #510 crash-repair BirthPrefs modal at launch (AX-invisible, layer-8 window) |
| RC-S5 unknown modal | fail (observed `running`) | fail | `RC436 Probe` dialog now classified and `blocked` reached — same refused-recovery wall as S4; resolved in attempt-13 |
| RC-S6 AX-invisible | environment | environment | shape not fabricatable on demand — honest non-pass |
| RC-S7–S8 | pass | pass | |
| RC-S9 permission | blocked | blocked | TCC grant held — structurally non-runnable, honest non-pass |
| RC-S10 mid-op abort | pass | pass | |
| RC-S11 AX non-vend | pass | pass | |
| RC-S12 monitor loss | blocked ×2 | blocked → **pass** (`r12-s12b`) | first attempt found no foreign AE 2026 in census (user-side timing); retry passed |
| RC-S13 op battery | pass | pass | |
| RC-S14 recording | pass | pass | |
| RC-S15 multi-instance | pass | pass | |
| RC-PLAN-B ×2 | pass | pass | repo-side runs (swift GUI helpers resolve only from checkout) |

## Scenario ledger

`scenario-ledger.jsonl` — every attempt including RC-S17 recovery sweeps and aborted/blocked rows. Session roots `/tmp/rc-r12-sessions` (not committed).

## Follow-ups landed from this attempt

- #547/#548 — main-window blocking false-positive (landed before this freeze)
- #549/#550 — refused-recovery escalation to needs-human/quarantined (attempt-13 candidate)

## Known remaining walls (honest non-passes)

- **S3**: expected-modal *press* requires non-console session — `specs/isolated-ae` scope, unchanged.
- **S4/S5 pre-#550**: refused recovery left classified dialogs in `blocked`; fixed and verified in rc-r13.
- **#510 crash-repair BirthPrefs modal**: re-arms on every force-quit/SIGKILL of the verify clone; AX-invisible, blocks readiness. Environment hygiene only — never counted as product recovery.
- **S6/S9**: environment-structural non-passes, same as prior attempts.
