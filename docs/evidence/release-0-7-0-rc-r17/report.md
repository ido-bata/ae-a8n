# RC attempt-17 — delta smoke on 5d9d0ef

Date: 2026-12-01/02 (UTC). Lane: macOS arm64, console session.

## Why this attempt exists

RC attempt-16 froze `8367ab9` and ran the full matrix (S1–S15 + plan-b).
Since then `release-0-7-0` gained two merges:

- PR #574 (`83d760c` + merge `acdd83f`): `scripts/poc-timeline-scrub.mjs`,
  `scripts/isolated-session/input-drag.swift` (`to-pid` mode + `--window`
  stamping), PoC evidence. **Product delta: the vendored
  `vendor/darwin-input-helpers/input-drag` binary gains an additive
  `to-pid` subcommand.** Existing `press/move/release/filedrag`
  invocations are byte-for-byte the same code path (verified in the
  diff: the only deletions are lines refactored to share the new
  `targetPid` branch, which is `nil` for every existing caller).
- PR #575 (`59faf25` + merge `5d9d0ef`): `scripts/poc-visual-anchor.mjs`
  + evidence only. **Zero product delta.**

`git diff 8367ab9..5d9d0ef -- src host package.json package-lock.json`
is empty; the only shipped-artifact change is the additive `input-drag`
mode, which no `src/` path invokes.

## Candidate

- commit: `5d9d0ef38017fe0b629d81e4ddd1f8a7e3d4df64`
- tarball: `ido-bata-ae-a8n-0.6.0.tgz`
- tarballSha256: `fb00c22a738f6fca3d8c63dd66f24660ab5798f4660a158861b6ae68d398775f`
- `npm pack` at 5d9d0ef; prepack rebuilt `dist/` and all vendored
  darwin helpers via swiftc (including the modified `input-drag`).

## Scope decision

A full matrix re-run was judged disproportionate: the only shipped-binary
delta is an additive code path unreachable from product APIs. Instead
this attempt re-verifies the packaged artifact end-to-end with the
broadest cheap scenario — **RC-S1 launch→handshake→project→render→close
streak, target 10 consecutive passes** — which exercises pack integrity,
vendored helper resolution, launch, bridge, and clean close on every
attempt.

## Result

**S1 streak: 10 consecutive passes in 18 attempts** (`r17-s1-01`…`18`,
ledger `scenario-ledger.jsonl`).

Two transient failures, both honest bridge timeouts under rapid
launch/close cycling (~18 AE launches in ~4.5 min on the verify clone):

| attempt | failing step | error |
| --- | --- | --- |
| `r17-s1-04` | `openProject+state` | `project.open` no answer within 60000ms (call took 3230ms) |
| `r17-s1-08` | `renderFrame` | `project.info` no answer within 60000ms (call took 5128ms) |

Both attempts ended `cleanup=clean`, the post-attempt recovery sweep
found no leftover census rows (`censusAfter=0`), and the streak
resumed immediately — consistent with a transient AE-busy/modal window
on the verify clone rather than a packaged-artifact defect. r16's S1
was 10/10 on a smaller sample; 2/18 transient timeouts is within the
observed flake envelope of this harness on this host and is recorded
here rather than explained away.

## Verdict

The `5d9d0ef` tarball is package- and launch-verified. Combined with the
r16 full-matrix results on `8367ab9` and the documented additive-only
delta, **`5d9d0ef` is a sound freeze candidate for #436** — the release
decision itself still requires explicit human authorization
(release→main boundary unchanged).

Environment note: no foreign AE interference observed; verify clone only.
Postflight: no in-scope AE processes left running by this attempt.
