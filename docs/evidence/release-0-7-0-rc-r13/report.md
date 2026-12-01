# RC attempt-13 — targeted re-verification on the post-#550 freeze

Candidate: `9c55f3ee84734b1d67e2823baa0458530ca757dc` (`origin/release-0-7-0` merge of PR #550), tarball sha256 `1f6eb6601681dd012114955e6e45fbd74027255a57f10a80e19d947a4057a53d`, packed consumer `/tmp/rc-r13-consumer` (vendored `darwin-window-ops` helpers present).

## Scope

Attempt-12 (`rc-r12`, candidate `6af4767`) ran the full matrix: S1 streak 10/10, S2 pass (two-phase crash→rebuild), S6 environment, S9/S12-blocked→S12-pass on retry, S7/S8/S10/S11/S13/S14/S15/plan-b×2 pass. Its remaining fails — S3/S4/S5 — shared one wall: the modal was **detected and classified correctly** (e.g. S4's save prompt → `after-effects-unsaved-changes`/`human-required`/`A8N-AE-011`; S5's unmarked alert → `unknown`) but supervision stayed `blocked` because recovery was **refused before classification** (console-session guard: uid 501 is the console session, so `MacGuiRecovery` refuses all GUI mutation by design) and #544's terminal dispatch only fired on classified outcomes.

PR #550 (#549) added the fallback: a refused, unclassified recovery outcome now escalates from the monitor's durable blocking tiers — `unknown` → `quarantined`, `human-required` → `needs-human`; expected-modal refusals and auto-safe/report-only tiers are unchanged.

This attempt re-verifies **only the scenarios the change can reach** — recovery-refused modal paths. All other code paths are identical to the rc-r12 candidate; rc-r12's matrix stands for them.

## Results

| scenario | verdict | detail |
|---|---|---|
| RC-S4 human-required modal | **pass** | `r13-s4` fail = environment (crash-repair BirthPrefs modal armed by r12 force-quits; cleared by dismiss+clean-quit, same #510 shape). `r13-s4b` **pass**: promptSave fired the native save prompt → call timed out honestly → recovery refused (console session) → fallback escalated to `quarantined` (an additional `unknown`-tier blocking window was present alongside the `human-required` save prompt; quarantine is the spec'd terminal when unmeasured state coexists). Scenario accepts needs-human/quarantined. |
| RC-S5 unknown modal | **pass** | `r13-s5`: `rc436.unmarkedAlert` blocked the call → `RC436 Probe` dialog classified `unknown` → refused recovery → fallback dispatched `quarantine`; wait observed `phase: quarantined`. First real-host `quarantined` terminal for an unmeasured dialog. |

## Environment notes (not product evidence)

- The verify clone's crash-repair dialog ("クラッシュ修復オプション", BirthPrefs `UI_MessageBox`) re-arms on every force-terminate/SIGKILL — the same #510 blocker documented since rc-r3. Cleared for `r13-s4b` by one synthetic click on 続行 followed by a clean `quit`; recorded here as environment hygiene, never counted as recovery proof.
- `r13-s4` (first attempt) failed readiness on that modal — honest environment fail, retained in the ledger.
- S3 (expected-modal press) was not re-run: its pass requires an actual GUI press, which the console-session guard refuses **by design** — it needs the isolated-session environment (`specs/isolated-ae`), unchanged by #550.

## Ledger

`scenario-ledger.jsonl` — 2 scenario attempts (RC-S4 ×2, RC-S5 ×1) + RC-S17 sweep rows. Session roots `/tmp/rc-r13-sessions` (not committed).
