# Cua Driver backend (#637)

`src/cua/` is an optional provider boundary for semantic macOS GUI
observation and action through [Cua Driver](https://github.com/trycua/cua)
(`cua-driver` CLI, evaluated at 0.73.7). It exists so an AE automation
that has earned the relevant authorization can observe and act on an
owned window through the driver's AX/snapshot machinery instead of raw
pixels — and so that every refusal the driver reports arrives as a
typed verdict rather than a silent workaround.

**This is a provider, not a route.** Nothing in ae-a8n calls it by
default; constructing `CuaGuiBackend` with a `CuaClient` is the opt-in.
Whether a given operation may use it remains the admission boundary's
(#636) and the per-class safety gates' decision, unchanged.

## Using it

```ts
import { CuaGuiBackend } from "../src/cua/backend.js";
import { CuaCliClient } from "../src/cua/client.js";

const backend = new CuaGuiBackend({ client: new CuaCliClient() });

const discovery = await backend.discover();   // availability + capability table
const windows = await backend.listWindows({ pid: aePid });
const target = await backend.resolveWindow({ pid: aePid, title: "My Comp" });
// target.attribution is "unproven" — upgrade to "owned" only through
// the census/attribution owner, never by assertion here.

const state = await backend.windowState({ ...target.value, attribution: "owned" });
const acted = await backend.act(target.value, {
  kind: "click",
  elementToken: "<snapshot_id>:N",   // must come from state.snapshotId
});
```

`CuaClient` is an injected port (`call(tool, args) → CuaRawResult`), so
tests and alternative transports (the driver's MCP endpoint, a remote
daemon) plug in without touching the contract.

## The contract, in one table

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

`CUA_CAPABILITIES` (`src/cua/capabilities.ts`) is the B01 table:
20 rows covering enumeration, AX/pixel observation, semantic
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
- `unsupported` / `needs-human` — no mechanism (IME composition is
  ae-a8n's own `src/input` contract) or blocked on a human fact.

`delivery_mode` is deliberately absent from `CuaAction`: foreground
delivery cannot be requested even with `allowRestricted`, because it
is `permission-required`, not `restricted`.

## What is NOT here yet

- **Real-host qualification.** Requires the #636 execution-boundary
  qualification (independent deadline enforcer, non-escape
  containment). Until that lane exists every row stays at
  `automated test`/`implemented` — the fake-client tests in
  `test/cua/backend.test.ts` prove the contract, not the driver.
- **Public package export.** `src/cua/` is not yet in `package.json`
  `exports`; it is reachable for in-repo consumers and opt-in source
  imports. Widening the public surface is a release decision.
- **Session-label fan-out.** The label reaches lifecycle tools only;
  element tokens are snapshot-scoped so observe→act→verify needs no
  named session. Cursor/recording/config session semantics are a later
  refinement if a consumer needs them.
- **`run_steps`/`run_script` batching.** Single-tool calls only; batch
  execution is a future ticket if call latency matters.
