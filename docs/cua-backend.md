# Cua Driver backend (#637)

`src/cua/` is an optional provider boundary for semantic macOS GUI
observation and action through [Cua Driver](https://github.com/trycua/cua)
(`cua-driver` CLI, evaluated at 0.73.7). It exists so an AE automation
that has earned the relevant authorization can observe and act on an
owned window through the driver's AX/snapshot machinery instead of raw
pixels — and so that every refusal the driver reports arrives as a
typed verdict rather than a silent workaround.

**The public API discovers the CLI and classifies saved evidence offline.
It does not open an execution route.**
The adapter stays internal. An operation still needs its own admission
and safety checks ([ADR-0011](adr/ADR-0011.md), [ADR-0012](adr/ADR-0012.md)).

## Using it

```ts
import { diagnoseCua } from "@ido-bata/ae-a8n";

const result = await diagnoseCua({ timeoutMs: 3_000 });
console.log(result.verdict, result.code, result.advertisedTools, result.nextAction);
```

`diagnoseCua` uses the `cua-driver` command on `PATH` on macOS. It checks
the exact evaluated CLI version, plain `status`, and the inputs
advertised by `describe list_windows`, `describe get_window_state`, and
`describe end_session`. No tool is called. The API takes no PID, window,
session, ownership assertion, or binary override. It never queries or
changes permissions or starts the daemon. `discovered / target-unverified`
means the local CLI advertised the expected schemas and reported a
running service; it says nothing about daemon version, permissions, or
whether a specific window is safe to observe.

The 1–30,000 ms budget (default 3,000 ms) covers the entire discovery.
On timeout the API stops waiting for its CLI child, not for cleanup of
any shared daemon or application. An expired request starts no further
commands. A stopped service or unsupported schema is returned with a
typed code and a next action, without falling back to a GUI operation.

## Classify a saved modal offline

```ts
import { diagnoseCuaModal, type CuaModalTarget } from "@ido-bata/ae-a8n";

function reviewSavedModal(expected: CuaModalTarget, capture: unknown) {
  const { status, dialogClass, action, nextAction } = diagnoseCuaModal(expected, capture);
  console.log(status, dialogClass, action, nextAction);
}
```

Supply the expected PID, window ID, launch generation and snapshot ID
from an independent record. The package-defined capture envelope has
`generation`, `window: { pid, window_id, title, kind: "dialog" }` and
`state`. The saved `state` must carry `pid`, `window_id`, `snapshot_id`,
`elements_complete: true`, `truncated: false`, and `elements` and
`observations` arrays. This is an offline input contract, not a claim that
the installed driver returns this shape. Do not fill in missing identity
or completeness fields. Any `element_token` must have the form
`<snapshot_id>:<integer>` and name the expected snapshot.
Mismatched identities, partial or degraded
captures, and missing static text are not classified. Only `AXStaticText`
values or labels contribute to the body; buttons, editable fields,
markdown, and images do not.

The [#722 PNG transcript](https://github.com/ido-bata/ae-a8n/issues/722#issuecomment-8190303942)
supports the wording for a report-only disk-cache capacity notice. The
separate #682 record supplies only the title. Neither establishes a Cua AX
capture, an independently bound live target, or a delivery route.
`cache-warning` does not indicate a failed write; actual ENOSPC or EDQUOT
is reported by the storage diagnostic. Other classifiable bodies remain
`unknown-dialog` (`A8N-SEC-001`). The diagnostic always returns `hold`: it
does not contact Cua or AE, grant input, clear the #693 pending-request
hold, release a claim, or authorize replay or recovery.

## Internal adapter verdicts

| Situation | Verdict | Code |
| --- | --- | --- |
| Binary missing / spawn failure | `failed` | `unavailable` |
| Daemon unreachable, timeout, bad output | `failed` | `backend-lost` |
| Capability row is `unsupported` | `refused` | `unsupported` |
| Capability is `restricted` without `allowRestricted` | `refused` | `unsupported` |
| Capability is `permission-required` | `refused` | `denied` |
| Attribution not `"owned"` | `refused` | `unproven` |
| Element token stale / never issued | `refused` | `stale-target` |
| Locator matches 0 / >1 windows | `refused` | `unavailable` / `ambiguous-target` |
| Driver consent refusal (`automation_consent_required`, …) | `refused` | `denied` |
| Driver `effect:"unverifiable"` | `indeterminate` | `unknown-outcome` |
| Driver `effect:"refused"` / error payload | `refused` | `refused`/`denied`/`stale-target` |

Nothing is retried inside the backend; `indeterminate` means "delivery
unproven" and the caller decides — never an automatic resend.

Two consistency hooks keep the provider inside the repo's existing
contracts: `onAudit` emits one `CuaAuditRecord` per driver call (same
role `InputAuditRecord` plays for `src/input`; a throwing sink can never
change a verdict), and `discover()` reports `versionMatchesEvaluated` —
exact semver equality against the evaluated driver version, `null` when
unparseable. A different driver version is a different capability
surface; the table claims nothing beyond what was measured.

## Capability honesty

`CUA_CAPABILITIES` (`src/cua/capabilities.ts`) covers enumeration, AX/pixel observation, semantic
pointer/text/value/keys/hotkey/scroll/menu/frame/verify, session lifecycle,
background launch, foreground delivery, desktop-global input, and IME
composition. Classification:

- `supported` — mechanism exists and the adapter maps it (still
  `implemented`/`automated test` verification; nothing is real-host
  proven).
- `restricted` — exists but is not a default route (pixel drag:
  window-local coordinates, no element-token path; hotkey chords:
  B01 excludes them from default routes). Requires
  `allowRestricted: true` per call.
- `permission-required` — needs authorization this contract cannot
  grant (foreground delivery's real HID transitions, desktop-global
  input). Refuses `denied` at this layer.
- `unsupported` / `needs-human` — no adapter mechanism or blocked on a
  human fact. The CLI advertises `launch_app`, but the adapter does not
  implement it. A new-instance request does not prove ownership.

`delivery_mode` is deliberately absent from `CuaAction`: foreground
delivery cannot be requested even with `allowRestricted`, because it
is `permission-required`, not `restricted`.

## What is NOT here yet

- **Real-host qualification.** Requires the #636 execution-boundary
  qualification (independent deadline enforcer, non-escape
  containment). Until that lane exists every row stays at
  `automated test`/`implemented` — the fake-client tests in
  `test/cua/backend.test.ts` prove the contract, not the driver.
- **Public window observation and action.** No target-bound public
  execution is exposed. The 0.73.7 CLI advertises PID-scoped enumeration
  (including modal layers) and PID/window-scoped AX and pixel reads;
  that is not evidence that it can identify every AE dialog or isolate
  a user window. See upstream's [observation and delivery model](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)
  for context, not as proof of installed-version behavior.
- **Session isolation.** The adapter forwards an explicit label to
  window reads and `end_session`. The latter ends just the Cua session.
  It cannot terminate AE or establish that no processes remain.
- **`run_steps`/`run_script` batching.** Single-tool calls only; batch
  execution is a future ticket if call latency matters.
