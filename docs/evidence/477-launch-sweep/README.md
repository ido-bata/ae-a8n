# #477 real-host verification — launch-side AppStates sweep

Host: macOS arm64, AE 2027 `27.0x78` (bundle `27.0.0.78`) at
`/Applications/Adobe After Effects 2027/`. Candidate: branch `477`
(worktree `ae-a8n.477`), package built from `dist/`.
Public path only: `AfterEffects.launch({ installDir, sessionRoot })`.
Driver-spawned AE 2027 pids were the only processes signalled
(SIGKILL/SIGTERM). The concurrently running AE 2026 instance was never
touched; only one AE 2027 existed at a time.

## Result: **verified on real host**

The full defect loop was reproduced and then closed, with a negative
control proving causality.

### Timeline

| Step | Action | Outcome |
| --- | --- | --- |
| 1 | `AfterEffects.launch` (installDir = AE 2027) | ready in 16.9 s, owned pid 63374 (`launch-1.log`) |
| 2 | `AppStates` export | live entry `a6b182f8…`, `ProcessID: 63374`, `source.version: 27.0.0.78` (`appstates-after-launch1.json`) |
| 3 | `kill -9 63374` — death bypassing terminate/rebuild | pid gone; entry **remained** (`appstates-after-sigkill.json`) — the #477 gap |
| 4 | Fresh `AfterEffects.launch` | ready in 17.0 s, owned pid 68326 — **no BirthPrefs stall** (`launch-2.log`) |
| 5 | `AppStates` export + trace | stale `a6b182f8…` removed by the sweep; trace `session.launch.result.appStateSweep` carries the audit line; new live entry `8bd8e89b…` pid 68326 (`appstates-after-launch2.json`, `session-2/trace.jsonl`) |
| 6 | `sweepStaleLaunchAppStates` against live census (AE 2027 running) | `[]` — live entry kept, no import (`sweep-live-session.json`) |
| 7 | Second `AfterEffects.launch` while AE 2027 ran | attached in 2.7 s; sweep ran, live entry `8bd8e89b…` survived (`launch-3.log`, `appstates-after-launch3.json`) |
| 8 | `kill -9 68326` | stale entry `8bd8e89b…` remained (`appstates-after-sigkill2.json`) |
| 9 | **Negative control**: launch with `sweepAppStates: () => []` (pre-#477 behaviour) | readiness **timeout** after ~104 s; pid 74072 still running, `sample` shows `CEggApp::BirthPrefs → dvaui::UI_MessageBox::RunModal` on the main thread (`launch-nosweep.log`, `birthprefs-sample.txt`) — the exact #466 modal, armed by the stale record |
| 10 | `kill -9 74072`, then `AfterEffects.launch` (swept path) | ready in 13.2 s, owned pid 84625; sweep removed **both** stale entries `8bd8e89b…` and `f112dc9a…` (`launch-4.log`, `session-4/trace.jsonl`, `appstates-after-launch4.json`) |
| 11 | Cleanup | SIGTERM exited pid 84625; its `CrashOccurred` record was removed by a final direct `sweepStaleLaunchAppStates` call (`final-sweep-cleanup.json`). `AppStates` is now empty; no AE 2027 left running |

### What this proves

- A `SIGKILL`ed session's `AppStates` record survives (step 3) — the gap
  #466 could not cover.
- The launch-side sweep removes exactly the stale records before spawn
  (steps 4–5, 10), scoped to the target install's `27.0` prefix, and the
  launch reaches readiness with no modal.
- Live-session records are kept (steps 6–7), including on the attach
  path where the sweep still runs.
- Without the sweep the identical stale-record state reproduces the
  BirthPrefs modal and a readiness timeout (step 9) — the sweep is the
  disarm, not coincidence.
- Sweep audit lines land in `session.launch.result.appStateSweep` in
  `trace.jsonl` (success path verified; the failure path is unit-tested).

## Evidence files

- `appstates-*.json` — `AppStates` domain exports at each step
- `launch-*.log` — launch script output (timings, ownership)
- `session-*/trace.jsonl` — driver traces incl. `appStateSweep` audit lines
- `birthprefs-sample.txt` — `sample` stack proving the modal in the
  negative control
- `sweep-live-session.json`, `final-sweep-cleanup.json` — direct
  production-path sweep calls
