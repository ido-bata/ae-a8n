# RC attempt-16 — targeted re-verification on the post-#571 freeze

Candidate: `8367ab96f89331b452593431ebac05c1793d81ca` (`origin/release-0-7-0` merge of PR #570), tarball sha256 `e5f89b5f50093f54211e3e2627ce962eec2bd9077aa70faabea658424232cdf4`, packed consumer `/tmp/rc-r16-consumer` (vendored `darwin-input-helpers` + `darwin-window-ops` present; `ext/rc436-host.jsx` regenerated from this tarball, es3Validated).

This freeze adds since r15 exactly one src change: **#571 (PR #572)** — `#awaitResult` now checks the result-wait deadline *before* probing the result file, so a genuine result landing after budget expiry surfaces `TimeoutError` → recovery/grace reconcile instead of silent `ok` adoption. Everything else is identical to the r15 candidate.

Purpose: confirm RC-S7 (the scenario that exercises the fixed path) returns to pass, and that nothing else regressed.

## Headline results vs attempt-15

| scenario | r15 verdict | r16 verdict | delta |
|---|---|---|---|
| RC-S1 streak | pass 10/10 | **pass 10/10** (`r16-s1-01..10`) | unchanged |
| RC-S2 crash→rebuild | pass (two-phase `r15-s2q`) | **pass** (`r16-s2q`, two-phase) | single-shot `r16-s2` fail ×2 = the known monitor-lease limitation, identical to r9/r12/r14/r15; two-phase is the designed contract |
| RC-S3 expected modal | pass | **pass** (`r16-s3`) | unchanged |
| RC-S4 human modal | pass | **pass** (`r16-s4`) | unchanged |
| RC-S5 unknown modal | pass | **pass** (`r16-s5`) | unchanged |
| RC-S6 AX-invisible | environment | environment | shape not fabricatable on demand — honest non-pass, unchanged |
| RC-S7 unknown non-resend | **fail ×2** | **pass** (`r16-s7`) | **fixed** — see below |
| RC-S8 wrong focus | pass | pass | |
| RC-S9 permission | blocked | blocked | TCC grant held — structurally non-runnable, honest non-pass |
| RC-S10 mid-op abort | pass | pass | |
| RC-S11 AX non-vend | pass | pass | |
| RC-S12 monitor loss | blocked | blocked | no foreign AE 2026 in census — honest non-pass, retryable when a foreign instance exists |
| RC-S13 op battery | pass | pass | |
| RC-S14 recording | pass | pass | |
| RC-S15 multi-instance | pass | pass | |
| RC-PLAN-B ×2 | pass | pass | repo-side runs |

## RC-S7 — the #571 fix verified on the real host

`r16-s7` passed where both r15 attempts failed. The scenario drives `rc436.slowOp(20000)` under `timeoutMs: 3000` while AE's main thread is busy — the exact stall that let the genuine late result slip past the deadline in r15. With the deadline check ordered before the result probe, the post-budget result now surfaces `TimeoutError`, the execution record goes `timed-out`, recovery/grace reconciles explicitly, and the scenario's no-resend assertions hold. Combined with the r15 real-host verification recorded on #571, the contract "`timeoutMs` bounds caller-observed latency; late genuine results reconcile explicitly, never silently adopt" now holds on the frozen candidate.

## Notes on non-pass rows

- **`r16-s2` single-shot fail ×2**: `AfterEffects.rebuild` refused while the same-process in-process monitor (`ae-a8n-session`) still holds a fresh lease on the dead host — the documented public contract ("no live monitor still observes the dead pid"). The two-phase variant (`s2-phase1` exits so the monitor dies and the 30s lease TTL expires, then `s2-phase2` rebuilds from a fresh process ≥40s later) passed as `r16-s2q`. Identical pattern to r9/r12/r14/r15; the monolithic `s2-crash-rebuild.mjs` remains in the harness for regression coverage of the refusal itself.
- **`r16-s6`/`r16-s9`**: environment-structural non-passes, identical to every prior attempt.
- **`r16-s12` blocked**: requires a foreign (user-owned) AE 2026 in census; none was running. Retryable when the user lane has an instance.

## What this attempt proves for #337

- The only src delta vs r15 (#571 deadline ordering) fixed the one real defect r15 surfaced and regressed nothing else: every previously-passing scenario still passes.
- The matrix is now green on `8367ab9` except the standing honest non-passes: S6/S9 (environment-structural), S12 (foreign-target availability).
- This candidate is the right freeze for the #436 release decision pending the standing gaps tracked on #509/#510/#511/#500.
