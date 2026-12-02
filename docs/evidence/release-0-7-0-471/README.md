# #471 real-host verification attempt — AE 2027 27.0x78 build 78, macOS arm64

Candidate: branch `471` (worktree `ae-a8n.471`), package built from `dist/`.
Public path only: `AfterEffects.launch({ installDir: "<AE 2027>", sessionRoot })`,
`ae.openProject`, `project.createComp`, `project.state`, `ae.close({ unsavedChanges: "discard" })`.
Foreign AE 2026 (user's, pid 1222 at time of writing) was never touched;
only driver-spawned AE 2027 pids were observed/killed.

## Result: **environment-blocked — fix NOT yet verified on real host**

### What was proven on real host

1. **Defect reproduces on AE 2027 with the #464-era code path.** First run
   (host fix-v1, which still evaluated `project === before` / `project.dirty`
   outside a guard): `session.close({unsavedChanges:"discard"})` after
   `project.open(fixture.aep)` + `createComp` (dirty) failed with
   `ReferenceError: オブジェクトが無効です` — the exact RC attempt-5
   signature. Trace: `session.quit` error → `session.close` error, host
   reported `error.name === "ReferenceError"`, `error.line === 551`
   (`var stillDirty =` in `closeProjectWithoutSaving`). This also proved the
   invalid-object error **is** a `ReferenceError` by name, and that the
   throw escapes from the comparison/property-read region — not only from
   `project.dirty`.

2. **Environment blocker**: every launch after the first was stopped by the
   known `CEggApp::BirthPrefs → dvaui::UI_MessageBox::RunModal` modal
   (sample stacks in `birthprefs-sample-*.txt`; identical signature to
   `docs/evidence/release-0-7-0-rc-s17`). Readiness probe timed out at
   `app.info` on pids 70930, 4457, 55694, 82341 — all driver-spawned, all
   left running by the fail-closed launch path and killed by hand
   (SIGTERM then SIGKILL) afterwards. This is the same human-dismiss-only
   anomaly documented in RC-S17 / issue #458; automation may not press it.

### Fix-v2 status

`host/a8n-host.js` now routes every post-close `app.project` interaction
through invalid-object-tolerant helpers (`currentProject` probes a property
read inside try/catch; `stillDirty` and `projectWouldPromptOnQuit` wrap the
whole comparison+read region). Fake-host coverage:
`test/host-fail-closed.test.ts` — 18 tests green including two new #471
cases (invalidated project reference; `app.project` read itself throwing).

**Verification level reached: `automated test` (fake host) + real-host
defect reproduction. The fix itself is `fake/mock only` until a launch gets
past BirthPrefs — rerun `/tmp`-equivalent steps (recorded in PR #474) once a
human dismisses the modal.**

### Notes for the rerun

- `CrashOccurred` in `com.Adobe.After Effects.27.0.plist` was observed
  `true` after the SIGKILLs and reset to `false` during diagnosis; it was
  not the BirthPrefs trigger (block persisted with it false).
- First launch of the day answered `app.info` in ~17s, so a clean launch is
  fast when BirthPrefs does not fire.
