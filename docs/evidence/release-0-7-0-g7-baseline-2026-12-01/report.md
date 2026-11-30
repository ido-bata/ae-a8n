# G7 pre-RC baseline — representative op battery (2026-12-01)

release-acceptance spec §6 requires budgets declared **before** the RC run,
fixed from a pre-RC baseline measurement. This is that baseline: the
representative-op set measured on the fixed candidate line
(`release-0-7-0` @ `fef530c`, packaged `dist/`), real host, verify clone.

## Environment

- Host: `~/.ae-a8n-verify` AE 27.0x78 clone (ditto copy, original signature)
- Co-resident foreign instances: user's AE 2027 (pid 16332) — non-interference maintained
- Transport: script-invocation (`DoScriptFile`), console Aqua session (uid 501)
- Machine: macOS 27.2.1, Apple Silicon
- Raw data: `baseline.json` (per-op `durationMs` arrays + summary)

## Method

`AfterEffects.launch({ installDir })` → 3-op warmup → 10 iterations of each
op → 5 iterations of `guiState({readings:true})` → `close()`. Timings are
wall-clock `performance.now()` around the public API call. `launch.cold` and
`op.close` are n=1 (single launch/quit per process); all other ops n=10
(readings n=5 — cost is ~9s each).

## Results (ms)

| op | n | p50 | p95 | min | max | plan §3 初期目標 p95 / 打切り |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| launch.cold | 1 | 18300 | — | 18300 | 18300 | （工程別、cold/warm 分離対象） |
| op.info | 10 | ~0 | ~0 | 0 | 0 | 内部Ping 150 / 500 — **cached probe, live-call 計測ではない**（下記注） |
| op.guiState | 10 | 419.6 | 654.9 | 213.5 | 654.9 | 軽量状態観測 50 / 150 — **目標超過 (~4–9x)** |
| op.panel.identify | 10 | 213.3 | 290.9 | 143.0 | 290.9 | 単発AX 100 / 300 — p50 は目標内、p95 は境界 |
| op.panel.measure | 10 | 201.1 | 405.5 | 144.6 | 405.5 | 同上 — p95 が打切り超過の外れ値を含む |
| op.comps | 10 | 292.0 | 10290.1 | 145.6 | 10290.1 | 軽量内部操作 300 / 操作別 — **p95 に ~10.3s の外れ値2件** |
| op.project | 10 | 231.3 | 10340.5 | 139.2 | 10340.5 | 同上 — 同じ外れ値パターン |
| op.guiState.readings | 5 | 8879.5 | 10256.7 | 1249.7 | 10256.7 | capture+OCR 400 / 1200 — **大幅超過（opt-in deep observation）** |
| op.close | 1 | 10709.1 | — | 10709.1 | 10709.1 | 通常終了 3 / 8 — **打切り超過**（quit の process-exit 待ちを含む） |

## Honest findings

1. **`op.info` は live request ではない**: `ae.info()` returns the
   handshake-cached `ApplicationInfo` — 0ms is expected and must not be
   counted as a ping measurement. A real in-session ping is
   `ae.project()`/`ae.comps()` class (~140–290ms typical).
2. **guiState p50 420ms / p95 655ms** exceeds the 50/150ms plan target by
   ~4–9x even after #533's pid-accurate listing. Remaining cost is the
   census+AX-unaccounted analysis and per-window classification, not the
   osascript listing (that part is now ~200ms helper time). Candidate SLO
   fix: either retune the budget with measured justification (goal.md
   permits budget changes with recorded rationale) or profile the
   residual ~200ms.
3. **comps/project p95 ~10.3s outliers** (2 of 10): both landed on
   consecutive late iterations — consistent with an AE-side stall
   (ExtendScript engine busy / GC / disk), not transport. n=10 is too
   small for a stable p95; the RC run needs the manifest's larger
   attempt count. Recorded, not smoothed.
4. **readings:true ~8.9s p50** remains far over the 400ms/1.2s OCR budget.
   It is opt-in deep perception (per-surface screencapture+tesseract,
   now parallel+downscaled); the budget row likely needs an explicit
   "deep observation" class carve-out or a smaller surface budget.
5. **close() 10.7s > 8s 打切り**: includes AE's own shutdown + process
   exit wait. Whether this is ae-a8n overhead or AE shutdown time needs
   a breakdown (the wait loop polls process existence; AE 27 quit is
   genuinely slow). n=1 — treat as indicative only.
6. **launch.cold 18.3s**: includes app spawn + readiness probe
   (ExtendScript answer). Cold/warm split per goal.md; warm re-attach
   path not measured here.

## Proposed manifest budgets (for RC-S13, to be fixed in the run manifest)

Derived from this baseline with headroom, pending spec-owner review —
these are proposals, not self-authorizing numbers:

| op class | proposed p95 budget | basis |
| --- | ---: | --- |
| lightweight internal op (info-cached excluded; comps/project class) | 1.5s typical, 15s tail-allowance for AE-side stalls | p50 ~230–290ms, p95 outlier 10.3s |
| guiState (no readings) | 1.0s | measured p95 655ms + headroom |
| panel identify/measure | 0.6s | measured p95 ~290–405ms + headroom |
| guiState readings (deep) | 15s | measured p95 ~10.3s + headroom; carve out as deep-observation class |
| close | 15s | measured 10.7s + headroom |
| cold launch | 60s | measured 18.3s + headroom (readiness budget is 180s) |

## Limitations

- n=10/5 is a smoke baseline, not the RC attempt count; p95 here is the
  observed max-ish, not a stable quantile.
- Single host build (AE 27.0x78), single platform (macOS), console
  session — isolated-session and Windows numbers are separate lanes.
- User's AE 2027/2026 co-resident — realistic shared-host conditions,
  which is the point of the non-interference constraint.
