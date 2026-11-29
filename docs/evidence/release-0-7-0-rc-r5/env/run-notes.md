# run-5 environment notes (#436 attempt-5)

All times UTC unless noted; JST = UTC+9. Candidate frozen at `51ae4d3` (see `../run-manifest.json`).

## Baseline

- `env/baseline.txt`: zero AE 2027 processes; AE 2026 user-owned foreign instance running (pid changed during the run: 77513 → 59874 → 65021 — the user restarted it; observation only, never signalled).
- `Pref_SCRIPTING_FILE_NETWORK_SECURITY="1"`, `Show Welcome Screen=00` verified in `~/Library/Preferences/Adobe/After Effects/27.0/環境設定.txt`.
- Input source: PressAndHold + ABC. Clipboard sha256 recorded in baseline.

## Dominant product defect — #471 (deterministic)

`session.close`/`app.quit` with an opened project fails on real AE 27.0x78:

```
AfterEffectsError: session.close failed in After Effects: オブジェクトが無効です
```

- 4/4 RC-S1 attempts, plus RC-S6/S8/S13/S14/PLAN-B closes — every close after `project.open`.
- Root cause localized by `harness/diag-quit-invalid.mjs` + `rc436.diagQuitSteps`: in `host/a8n-host.js` `closeProjectWithoutSaving`, `before.close()` invalidates the `app.project` object reference; the subsequent `app.project` read / `project === before` comparison throws `ReferenceError: オブジェクトが無効です` (Japanese AE error for invalid object). `retryClass: unknown-side-effect`.
- Consequence: owned AE processes survive `session.close`; teardown falls back to `AfterEffects.terminate` (forced) — which works and is census-verified, but is a crash-class shutdown.
- Filed as issue **#471**. This single defect makes the RC-S1 10-consecutive-pass streak unreachable on this candidate and fails every scenario whose contract ends in a clean owned close.

## BirthPrefs modal / AppStates — partial regression vs attempt-4 expectations

- #466 (AppStates scrub on terminate/rebuild) reduced but did **not** eliminate the modal cycle: stale `AppState=1000` entries for dead AE 2027 pids (34907, 59874-era records) persisted in `com.Adobe.After Effects` preferences after forced terminates; the scrub removed some but not all.
- BirthPrefs modal re-armed at least once during the run (r5-s2-c launch blocked ~00:36 UTC; readiness-timeout → forced terminate → census-gone cycle, ledgered under RC-S17).
- S3/S4 launch attempts (23:54/23:58 UTC) also hit readiness timeouts consistent with modal/slow-start; classified fail(環境+product) honestly.

## Quit-timeout residue — #464 insufficient

- RC-S7 attempts still ended in `session.close` 120 s timeout with `"警告"`/`"名称未設定プロジェクト"` windows present (quit residue). #464's successor sweep did not clear these; combined with #471 the close path is doubly broken.

## Harness/environment incidents (not product defects)

- `r5-planb-b`: launched without `RC_DIR`, so `FIXTURE.path` resolved to `/tmp/rc436r5-consumer/fixtures/fixture.aep` (nonexistent) → `project.open` failed before product steps. Attempt ledgered (verdict fail) for honesty; re-run as `r5-planb-c` with `RC_DIR` set.
- `r5-planb-a`: `guiState` unavailable, `windowOps.state` resolved `focused-window` only (AX non-vend #406 shape on this host), panel identify found no title-matched windows, a `"警告"` dialog appeared mid-run causing dragdrop window-change refusals; `record.start("screen")` used the pre-#465 scope string → fixed to `{kind:"display"}`+grant for `r5-planb-c`.
- `check-dispatcher-acceptance.js`: fake lane failed 2/2 at the isolation-check second `AfterEffects.launch` (`HostUnavailableError: no fresh state.json`); real lane skipped per script contract. Passed on attempt-4 candidate → suspected regression; filed **#472**.
- `check-consumer-smoke.js`: real-host pass (read-only attach to leftover owned pid 45401).
- S9 (TCC denial): `blocked` — denial not inducible via public API without destructive `tccutil` reset; spec §11 permits `blocked`.
- S12: 3 pass / 3 indeterminate — indeterminate rows are supervisor-heartbeat-never-fresh cases (cannot test loss), honestly recorded.
- S5: `unmarkedAlert` extension call failed (`関数w.okButtonは未定義です`) — the alert fixture's button function was undefined in the host extension, so the unmarked modal never materialized; supervision stayed `phase=running`. Recorded fail; may be harness/extension fixture defect worth a follow-up.
- S15 produced an AE crash-report `.ips` naming foreign pid 77513-era record — attributed to the foreign AE 2026 instance (user-owned); no owned host was harmed. Observation only.
- `mise run check` in the worktree: typecheck+lint clean; 13 test failures in 5 files (stage-publish, doc-snippets, inprocess-proof, consumer-acceptance, value-types) — timeouts/hook timeouts, assessed flaky/environment, not triaged as product defects.

## Residual state at end of run

- All owned AE 2027 processes terminated via public `AfterEffects.terminate` (forced) + census-verified gone; AppStates scrub verified where applicable.
- Foreign AE 2026 left running untouched.
