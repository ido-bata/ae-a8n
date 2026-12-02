# #510 real-host evidence — startup-blocking modal → autonomous terminate → relaunch → ops (G2 正例)

Date: 2026-12-01 (JST 01:2x). Host: verify clone `~/.ae-a8n-verify/Adobe After
Effects 2027` (AE `27.0x78` build 78), launched and owned by ae-a8n
`release-0-7-0` HEAD (`a67a9f4`). User's own AE 2027/2026 untouched.

## Scenario

A self-deleting startup script (`Scripts/Startup/zz-a8n-once-modal.jsx`,
app-level install dir — clone-scoped, user prefs untouched) removed itself
and then triggered an ExtendScript error on first launch only, reproducing
the stale-dispatcher modal class (#520) as a launch blocker.

## Observed (`trace.jsonl`, `supervision.json`)

1. `session.launch` attempt 1: spawned pid 82830 → readiness `app.info`
   timed out after 131.8 s (`extendscript-response`/`timeout`); the script
   error modal stayed up. Supervision recorded probe-degraded evidence and
   the in-flight `app.info` settled `unknown` (`effectScope: "target"`).
2. `session.launch.relaunch`: authorized bounded relaunch fired
   (`relaunchesLeft: 1`).
3. `session.terminate`: graceful `quit` AppleEvent was **cancelled by the
   modal** (-128) → forced terminate delivered → pid 82830 **proven gone**
   (pid + start-time match). Stale app-state record removed so the crash
   flag could not re-arm.
4. Respawn pid 22741 (startup script already self-deleted → clean) →
   `session.launch` ok in 18.1 s, ownership `owned` ("pid 22741 is still
   the only instance").
5. Post-recovery ops through the normal public path: `ae.info()` →
   `27.0x78`, `ae.project()` ok, `ae.close()` clean. Total wall time
   ~160 s including the 131.8 s first-attempt readiness budget.

## Contract notes

- Recovery was fully autonomous: no human input, no GUI press (console
  session refuses GUI press by design — the authorized terminate →
  rebuild path carried it, exactly as `decisions.md` §2.6 specifies).
- `dialogClass`/`tier` were `null` on the relaunch decision: the blocker
  surfaced as readiness `timeout` + `unobservableModalSuspect`, which the
  #519 eligibility extension covers. The modal itself was resolved by host
  recycling, not by dismissal — matching the "人間によるmodal解除を
  自律復旧の成立として扱わない" constraint.
- The UNKNOWN `app.info` request was never resent; the new host served a
  fresh probe.
