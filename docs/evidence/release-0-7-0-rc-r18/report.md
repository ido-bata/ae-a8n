# RC attempt-18 — full matrix on the 0.7.0 freeze candidate

Date: 2026-12-03 (UTC). Lane: macOS arm64, console session.

## Candidate

- commit: `b5c8ca1f58d6eabb0a5a2d5e436453f5f91d34c6` (`origin/release-0-7-0` HEAD — merge of PR #606, the 0.7.0 version/changelog/package-spec ticket #605; freeze declaration on #436)
- version: `0.7.0` (first versioned candidate of the train)
- tarball: `ido-bata-ae-a8n-0.7.0.tgz`, sha256 `644f57438aaa40b1048a8e0fe9f4d88357cc8710b6a0570d24694da0b151f4cd`
- consumer: `/tmp/rc-r18-consumer` — `npm install` of the packed tarball; `ext/rc436-host.jsx` rebuilt via `ae-a8n extension build` from this tarball (`es3Validated: true`)
- repo-side checkout for plan-b: `/tmp/ae-a8n-rc18` @ `b5c8ca1`
- AE: owned verify clone `~/.ae-a8n-verify/Adobe After Effects 2027`; foreign user AE 2026 pid 14825 present for S12

## Why a full re-run (not delta smoke)

`8367ab9..b5c8ca1` carries ~46 merges with real `src/` deltas: compiled menu-AX vehicle (#578–#580), window-ops gate (#563), attach GUI observation (#598), input grant pass-through + darwin mouse channel (#596/#597), workspace/menu/evidence changes, and the 0.7.0 version prep (#605/#606). The r16/r17 evidence binds older candidates and is not reused as verdicts; the harness, fixtures and the standing environment-structural non-passes (S6/S9) are the reused parts.

## Results (scenario-ledger.jsonl — all attempts recorded)

| scenario | verdict | notes |
|---|---|---|
| RC-S1 streak | **pass 10/10** (`r18-s1-01..10`, ~7.8s/attempt, cleanup=clean) | first-try streak, no transient fails |
| RC-S2 crash→rebuild | single-shot `r18-s2` **fail**; two-phase `r18-s2q` **pass** | identical to r9/r12/r14/r15/r16: in-process monitor lease refuses rebuild of a host it still observes; phase1 exit → 30s TTL → phase2 rebuild is the designed contract |
| RC-S3 expected modal | pass | |
| RC-S4 human modal | pass | |
| RC-S5 unknown modal | pass | |
| RC-S6 AX-invisible | environment | shape not fabricatable on demand — standing honest non-pass |
| RC-S7 unknown non-resend | pass | #571 fix holds on 0.7.0 |
| RC-S8 wrong focus | pass | foreign AE 2026 pid 14825 present |
| RC-S9 permission | blocked | TCC — structurally non-runnable, honest non-pass |
| RC-S10 mid-op abort | pass | |
| RC-S11 AX non-vend | pass | |
| RC-S12 monitor loss | **pass** | foreign AE 2026 present this run (unlike r15/r16 blocked) |
| RC-S13 op battery | pass | |
| RC-S14 recording | pass | |
| RC-S15 multi-instance | pass | |
| RC-PLAN-B ×2 | pass ×2 | `r18-planb`, `r18-planb-r2` |

## Delta vs attempt-16

Identical verdict profile: every previously-passing scenario still passes on the 0.7.0 candidate; the only fails/blocked/environment rows are the standing structural ones (S2 single-shot lease contract, S6, S9). **S12 improved from blocked to pass** because a foreign AE 2026 was running this time — the scenario itself is unchanged.

## Honest non-pass / notes

- `recover` sweeps report `indeterminate recovered=[] censusAfter=1` after every scenario — the residual census entry is the foreign user AE 2026 (pid 14825), not leftover owned sessions; owned census is clean (`cleanup=clean` on launch-owning scenarios).
- S4/S5/S10 cleanup=`unverifiable` matches prior attempts (post-close census could not fully re-verify within the sweep bound; no residue found by later sweeps).
- First matrix invocation of plan-b failed on module resolution (harness staged outside the repo checkout); rerun from inside `/tmp/ae-a8n-rc18` passed both variants — recorded here for completeness, not hidden.

## What this proves for #436 / #337

The fixed 0.7.0 candidate (`b5c8ca1` + tarball `644f5743`) passes the full public-path acceptance matrix on real host macOS AE 2027: S1 10-consecutive streak, crash→rebuild (two-phase contract), modal classify/press/refuse/quarantine, UNKNOWN non-resend, wrong-focus refusal, mid-op abort honesty, AX non-vend degradation, monitor-loss detection, op battery budgets, recording, multi-instance isolation, and both plan-b GUI slices. Remaining non-passes are environment-structural and unchanged across attempts.
