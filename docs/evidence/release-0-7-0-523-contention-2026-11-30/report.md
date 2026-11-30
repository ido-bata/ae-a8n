# #523 real-host evidence — second-script contention on macOS AE 27.0

Date: 2026-11-30. Host: owned After Effects 2027 (`27.0x78`, build 78) instance
launched by ae-a8n (`script-invocation` transport), Japanese locale. The user's
own AE instances were not touched; the session ran on the console GUI session,
so GUI recovery was refused by design (see `recovery-*.evidence.json`).

## What was done

1. `AfterEffects.launch` on the real 2027 bundle → owned pid 64476, readiness
   `app.info` ok (`session3/trace.jsonl` seq 2–4).
2. A foreign script (`sleeper.jsx`, committed here) was delivered through the
   same `miscfile` Apple Event path ae-a8n uses, holding the ExtendScript
   engine ~12 s with a pure busy loop — standing in for any non-ae-a8n script
   source (CEP panel, user script, another automation).
3. `ae.close()` → `app.quit` was sent while the engine was busy.

## Observed

- AE rejected the second `DoScriptFile` and showed its contention warning.
  Supervision classified both windows correctly (`supervision.json`):
  - `after-effects-second-script` — `human-required`, `A8N-AE-004`, full
    Japanese text captured in `content.fields`:
    「After Effects 警告: ほかのスクリプトを実行中に 2 つめのスクリプトを
    実行しようとしたため、2 つめのスクリプトは実行されませんでした。
    この動作を変更するには、「DoScript"your_script_here" with override」を
    使用してください。」
  - `after-effects-script-progress` — `report-only`, showing
    「スクリプト sleeper.jsx を実行中... Script execution time 0 minutes
    11 seconds.」 proving the first script was still running.
- The contention annotation named the in-flight request and transport
  (`trace.jsonl` seq 7: "dispatch contention: 19464f8b… (app.quit,
  in-flight, transport …)").
- `app.quit` settled as `timed-out` (`execution.json`): the request never
  executed — AE explicitly did not run the second script — and was **not**
  resent. `session.quit`/`session.close` surfaced `TimeoutError` with
  `hostCondition: "modal"` and `blockingDialogClass:
  "after-effects-second-script"` (`trace.jsonl` seq 10–11) — the new #523
  field working end-to-end on a real host.
- The dialog **persisted after the first script finished** (progress window
  closed, warning stayed) — matching the Windows measurement that one OK
  does not reliably clear it; it was never pressed.
- `second-script-dialog.png` is a full-screen capture of the modal state.

## Contract consequences (implemented in this PR)

- The Japanese matcher addition makes this dialog classify as the measured
  `contention` class on macOS instead of falling into `A8N-SEC-001`
  quarantine.
- `TimeoutError.blockingDialogClass` / `AfterEffectsError.blockingDialogClass`
  carry the class to the caller; `runtime.timeout.contention` nextActions
  name the class, forbid blind resend, and keep the authorized
  terminate → rebuild path.
- Whether the rejected request was "the second script" or queued behind the
  first remains unproven → outcome stays `timed-out`/UNKNOWN, never
  auto-retried.

## Not yet proven

- Whether the gap can occur between two ae-a8n requests with no foreign
  script (hypothesis: engine teardown lags `DoScriptFile` return). Not
  reproduced here — every ae-a8n lane serializes on the osascript process.
- Whether `DoScript… with override` (named by the dialog itself) is a safe
  bounded retry primitive. Deliberately not used: override runs scripts
  concurrently, which is exactly what the serialization exists to prevent.
