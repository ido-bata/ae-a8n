# RC attempt-15 — full scenario-matrix re-run on the post-#563/#509/#510 freeze

Candidate: `1634c0407fc3d405f780ac045b0e9579149149c2` (`origin/release-0-7-0` merge of PR #569), tarball sha256 `24405af0ef1c7e202e9722e23f55df0ce6101e1958f7fc7d3fa7c4b956387030`, packed consumer `/tmp/rc-r15-consumer` (vendored `darwin-input-helpers` + `darwin-window-ops` present).

This freeze adds since r14: #563 window-ops mutation gate — move/resize/minimize/restore/maximize cleared, focus still refused (PR #564); #509 census occlusion estimate wired into panels/windowops resolve (PR #566); #510 UNKNOWN-hold GUI-lane proof + request-ledger durability + isolation-profile non-contact (PRs #567/#568/#569, evidence-only); #462 dialog-perception real-host readings (PR #565, evidence-only). The only src changes vs r14 are `src/windowops/gate.ts`, `src/api/window-ops.ts`, `src/windowops/resolve.ts`, `src/panels/*`, `src/platform/darwin/window-census.ts` — none touch the call/timeout path.

## Headline results vs attempt-14

| scenario | r14 verdict | r15 verdict | delta |
|---|---|---|---|
| RC-S1 streak | pass 10/10 | **pass 10/10** (`r15-s1-01..10`, ~11–52s each) | unchanged |
| RC-S2 crash→rebuild | pass (two-phase) | **pass** (`r15-s2q`, two-phase) | single-shot `r15-s2` fail = the known monitor-lease limitation (same as r9/r12/r14); two-phase is the designed contract |
| RC-S3 expected modal | pass | **pass** (`r15-s3`) | unchanged |
| RC-S4 human modal | pass | **pass** (`r15-s4`) | unchanged |
| RC-S5 unknown modal | pass | **pass** (`r15-s5`) | unchanged |
| RC-S6 AX-invisible | environment | environment | shape not fabricatable on demand — honest non-pass, unchanged |
| RC-S7 unknown non-resend | pass | **fail ×2** (`r15-s7`, `r15-s7b`) | **new** — see below |
| RC-S8 wrong focus | pass | pass | |
| RC-S9 permission | blocked | blocked | TCC grant held — structurally non-runnable, honest non-pass |
| RC-S10 mid-op abort | pass | pass | |
| RC-S11 AX non-vend | pass | pass | |
| RC-S12 monitor loss | blocked → pass (retry) | blocked | no foreign AE 2026 in census — user's AE was not running during this attempt; honest non-pass, retryable when a foreign instance exists |
| RC-S13 op battery | pass | pass | |
| RC-S14 recording | pass | pass | |
| RC-S15 multi-instance | pass | pass | |
| RC-PLAN-B ×2 | pass | pass | repo-side runs |

## RC-S7 analysis — event-loop stall defeats per-call timeout (issue #571)

Both `r15-s7` and `r15-s7b` returned `ok` from `rc436.slowOp(20000)` with `timeoutMs:3000` instead of throwing `TimeoutError`:

- The request envelope carried `timeoutMs: 3000` (`inbox/*.request.json`); the execution record went `in-flight → settled/ok` without ever passing through `timed-out`/`unknown`.
- `supervision.json` shows `monitor.heartbeatAt` ~1.3s after launch then `updatedAt` ~20s later, with `observationHealth: degraded` ("AX tree unserviceable … AX listed none", "the accessibility query in rebui's session failed") — the monitor's tick ran the pid-scoped AX listing via `runInSession` (**blocking `execFileSync`**, observation commands bounded to 10s each) while AE's main thread was busy inside the 20s script. The synchronous observation stalled the consumer's event loop for ~20s, so the call's 3s deadline timer could not fire until after the result file existed; `#awaitResult`'s first probe then read the genuine result and returned `ok`.
- In r14 the same stall occurred but ended before the result was written, so the deadline fired → `TimeoutError` → recovery refused → `timed-out` record → scenario pass. The outcome is **bistable on stall-vs-completion timing**, not a code regression: `git diff 5996f8f..1634c04 -- src/` touches only windowops/panels/census — nothing in the call path.
- Safety-wise the returned value is genuine (no resend, no guess); the violated contract is `timeoutMs` as a caller-observed latency bound. Filed as **#571** with root-cause and fix options (async observation path vs deadline-check ordering vs documented best-effort semantics).

## Notes on non-pass rows

- **`r15-s2` single-shot fail**: identical to r9/r12/r14 — `AfterEffects.rebuild` refused while the same-process monitor lease still observes the dead host; the two-phase contract passed as `r15-s2q`.
- **`r15-s6`/`r15-s9`**: environment-structural non-passes, identical to every prior attempt.
- **`r15-s12` blocked**: requires a foreign (user-owned) AE 2026 in census; none was running. Same structural condition as r12's first attempt — retry when the user lane has an instance.

## What this attempt proves for #337

- The matrix is green on the post-#563/#509/#510 candidate except: S6/S9 standing environment non-passes, S12 foreign-target availability, and **S7 — a real, pre-existing contract gap now tracked as #571** (per-call `timeoutMs` can be defeated by synchronous supervision observation stalls; outcome bistable, not a regression of this freeze).
- The #563 gate-cleared window ops and #509 occlusion estimate did not regress any prior scenario.
- ADR-0010 press paths, UNKNOWN-hold/durability/isolation proofs remain consistent with r14 behaviour.
