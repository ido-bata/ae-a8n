# RC attempt-14 — full scenario-matrix re-run on the post-#560 freeze

Candidate: `5996f8fc8570d39f71c0d29ac8ffbdbb65dca919` (`origin/release-0-7-0` merge of PR #560), tarball sha256 `92f7c24e7c27277f157352e705e08a5c52f403c297b51ade010c0f2fe27bb410`, packed consumer `/tmp/rc-r14-consumer` (vendored `darwin-input-helpers` + `darwin-window-ops` present).

This freeze adds the #552 stack: ADR-0010 console-session recovery for AX-invisible AE dialogs — bounded pixel press via `CGEventPostToPid`, OCR word-box candidates, `defaultKey` press channel (PRs #554/#555/#559/#560). It is the first candidate carrying the new press paths, so S3–S6 exercise code that did not exist in r13.

## Headline results vs attempt-12/13

| scenario | r12/r13 verdict | r14 verdict | delta |
|---|---|---|---|
| RC-S1 streak | pass 10/10 | **pass 10/10** (`r14-s1-01..10`, ~9–37s each) | unchanged |
| RC-S2 crash→rebuild | pass (two-phase) | **pass** (`r14-s2q`, two-phase) | single-shot `r14-s2` fail = the known monitor-lease limitation (same as r9/r12); two-phase is the designed contract. `phase=resumed` (health `degraded`, expected post-crash), fixture re-opened, clean teardown |
| RC-S3 expected modal | fail (press refused, console session) | **pass** (`r14-s3`) | first real-host pass: `ui.alert` classified expected → `session.recover` outcome `dismissed` ("pressing OK in rebui's session", AX-visible `AXDialog "通知"`) → call returned `recovered:true` in 1.7s. The console-session press wall is gone for this class |
| RC-S4 human modal | pass (r13) | **pass** (`r14-s4`) | save prompt → `after-effects-unsaved-changes`/`human-required` → refused recovery → `needs-human`; honest non-mutation of a human-required dialog |
| RC-S5 unknown modal | pass (r13) | **pass** (`r14-s5`) | `RC436 Probe` → `unknown` → refused recovery → `quarantined`; first-pass consistent with r13 |
| RC-S6 AX-invisible | environment | environment | shape not fabricatable on demand — honest non-pass, unchanged |
| RC-S7–S8 | pass | pass | |
| RC-S9 permission | blocked | blocked | TCC grant held — structurally non-runnable, honest non-pass |
| RC-S10 mid-op abort | pass | pass | |
| RC-S11 AX non-vend | pass | pass | |
| RC-S12 monitor loss | blocked → pass (retry) | blocked → **pass** (`r14-s12b`) | first attempt found no foreign AE 2026 in census; user's AE 2026 (pid 97397, ae-test run) appeared mid-matrix and the retry passed |
| RC-S13 op battery | pass | pass | |
| RC-S14 recording | pass | pass | |
| RC-S15 multi-instance | pass | pass | |
| RC-PLAN-B ×2 | pass | pass | repo-side runs (swift GUI helpers resolve only from checkout) |

## Notes on non-pass rows (all honest, none product regressions)

- **`r14-s2` single-shot fail**: `AfterEffects.rebuild` refused while the same-process monitor lease still observed the dead host — the designed lease contract; the two-phase variant (`s2-phase1`/`s2-phase2`, monitor exit → 30s TTL → rebuild) is the intended path and passed.
- **Two aborted `r14-s2p` phase-1 attempts** (not ledgered as scenario fails): one harness env error (`RC_DIR` unset → fixture path resolved under the consumer dir), one launch-transient `project.open` timeout that left an `UNKNOWN` outcome — the rebuilt session then correctly refused resend under the #523 execution contract. Retried on a fresh session root (`r14-s2q`).
- **`r14-s3` supervision-post step** observed `recovering` at the 30s poll boundary (transition to `recovering` logged 1s after the wait expired); the modal itself was dismissed and the call completed — recorded as a timing marginality, not a failure.
- **S6/S9**: environment-structural non-passes, identical to every prior attempt.

## What this attempt proves for #337

- The full acceptance matrix is green on the post-#560 candidate except the two standing environment-structural non-passes (S6 AX-invisible fabrication, S9 TCC).
- S3's console-session expected-modal wall — the blocker documented since r12 — is resolved on real host.
- S4/S5 terminal escalations (`needs-human` / `quarantined`) hold on the new freeze.
- The ADR-0010 press paths shipped in this freeze did not regress any prior scenario; the AX-visible paths still take the AX press (S3 evidence shows the AX button press, not the pixel fallback).

## Scenario ledger

`scenario-ledger.jsonl` — every attempt including RC-S17 recovery sweeps and aborted/blocked rows. Session roots `/tmp/rc-r14-sessions` (not committed).
