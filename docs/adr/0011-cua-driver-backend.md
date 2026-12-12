# ADR 0011 — Optional Cua Driver semantic backend: provider boundary, not a route

- Status: accepted
- Date: 2026-12-08
- Issue: [#637](https://github.com/ido-bata/ae-a8n/issues/637) (B01–B05), program parent [#337](https://github.com/ido-bata/ae-a8n/issues/337), safety contract [#636](https://github.com/ido-bata/ae-a8n/issues/636)
- Spec: none yet — the capability table lives in `src/cua/capabilities.ts`; this ADR records the boundary decision the table encodes
- Relates to: [ADR-0009](0009-dialog-perception.md), [ADR-0010](0010-console-session-pixel-press.md)

## Context

Issue #637 asks whether Cua Driver (trycua/cua, MIT) can serve as an
optional semantic observation/action backend for macOS GUI automation —
the same class of problem ADR-0010 surveyed at source level and
rejected *as a dependency* for the bounded dialog-press path. #637
re-opens the question at provider scope: not "use Cua for dialog
recovery" but "can an AE automation opt into Cua as one typed backend
behind the existing safety gates".

The installed driver evaluated here is `cua-driver` **0.73.7**
(`~/.local/bin/cua-driver`, daemon on a per-user socket, skill pack at
`~/.agents/skills/cua-driver`). Its advertised surface was enumerated
via `list-tools`/`describe`: `list_windows`/`list_apps`,
`get_window_state` (AX tree + screenshot, `element_token` =
`snapshot_id:N`, `since:"latest"` diffs), `run_steps`/`run_script`,
semantic actions (`click`, `type_text`, `set_value`, `press_key`,
`hotkey`, `scroll`, `drag`, `invoke_menu`, `set_window_frame`,
`verify_state`) with `delivery_mode` background|foreground,
clipboard tools, and per-label session lifecycle
(`start_session`/`end_session`/`get_session`/`list_sessions`).

Two facts from that survey shape everything below:

1. **The driver is honest about its own limits.** It reports
   `effect:"unverifiable"` for deliveries it cannot prove (web-content
   typing, unverifiable hotkey chords), typed refusals for missing
   consent (`automation_consent_required`, `background_unavailable`),
   and `window_owner_pid_mismatch` for sandboxed panels owned by a
   panel service rather than the app pid. A provider boundary can map
   these to typed verdicts without inventing policy.
2. **Element tokens are snapshot-scoped, not session-scoped.** A token
   `<snapshot_id>:N` is valid only against the observation that issued
   it. Any caller that acts on a token must prove freshness itself —
   the driver will not.

## Decision

1. **Cua Driver is an optional provider behind `src/cua/`, injected as
   a `CuaClient` port.** `CuaCliClient` shells out to
   `cua-driver call <tool> <json>`; tests inject fakes. There is no
   in-process binding, no required runtime dependency, and no
   auto-detection: constructing `CuaGuiBackend` is the opt-in, and a
   host without the binary gets typed `unavailable`/`backend-lost`,
   never a silent fallback to another backend.

2. **The B01 capability table is the contract's spine.** Nineteen
   capability rows classify what the driver can do for an AE target:
   window enumeration, AX/pixel observation, semantic pointer/text/
   value/keys/scroll/menu/frame/verify, session lifecycle, and
   background launch are `supported`; pixel drag and hotkey chords are `restricted`
   (drag has no element-token path; B01 excludes hotkey chords from
   default routes — both require per-call opt-in); foreground delivery and desktop-global
   input are `permission-required` (TCC/Automation/foreground
   authorization this contract cannot grant); IME composition is
   `unsupported` (owned by `src/input/composition-observe`, never
   substituted). Every row ships at `implemented`/`automated test`
   verification — `verified on real host` is reserved for the #636
   execution-boundary qualification lane and is asserted nowhere.

3. **The backend enforces freshness and attribution, not policy.**
   `act`/`verify`/`set-window-frame` require `attribution === "owned"`
   (the census vocabulary `PanelTarget` already uses); `unproven`
   refuses before the driver is called. Element-token actions must
   carry a token whose snapshot prefix matches the backend's *own*
   latest observation of that (pid, window_id) — acting on a token the
   backend never issued, or one superseded by a newer observation,
   refuses `stale-target`. `resolveWindow` refuses
   `ambiguous-target` rather than picking a row.

4. **Verdicts map the driver's honesty fields, nothing is retried.**
   `effect:"performed"|"refused"|"unverifiable"` maps to
   `performed`/`refused`/`indeterminate` (`unknown-outcome`);
   consent-shaped error codes map to `denied`; transport failures map
   to `failed`/`backend-lost`. The backend never resends an
   indeterminate action and never upgrades a refusal into a retry
   through a different delivery mode. An optional `onAudit` sink emits
   one `CuaAuditRecord` per driver call — the same role
   `InputAuditRecord` plays for `src/input` — and `discover()` reports
   `versionMatchesEvaluated` so a driver version drift surfaces as
   data rather than silently changing what the table claims.

5. **Restricted and permission-required routes stay off every default
   path.** `restricted` capabilities (drag and hotkey chords today) require a per-call
   `allowRestricted: true`; `permission-required` capabilities refuse
   `denied` unconditionally at this layer — the authorization lives in
   #636's admission boundary and the per-class safety gates, not here.
   `cua-driver stop` is never issued; `end_session` is the only
   lifecycle mutation and it is per-label on the shared daemon.

## Why these choices

- **Provider, not route.** ADR-0010 rejected Cua as a *dependency* for
  dialog press because ae-a8n already had a proven bounded pipeline.
  #637's question is different: whether the driver's semantic surface
  (AX tree + element tokens + background delivery + honest effect
  reporting) is good enough to serve as *one optional backend* for
  operations that today have no semantic route at all. Keeping it a
  provider — behind attribution, freshness, capability and verdict
  contracts — means adopting it cannot widen any existing authority.
- **Snapshot-freshness enforcement in the adapter.** The driver scopes
  tokens to snapshots but happily acts on any well-formed token it is
  handed. The freshness record is cheap (one map per window) and
  converts a driver-side footgun into a typed `stale-target` refusal.
- **CLI subprocess over MCP endpoint.** `cua-driver call` is the
  documented stable surface, needs no bearer-token management, and its
  JSON contract is what `describe`/`list-tools` advertise. The MCP
  HTTP endpoint remains an option if call latency ever matters.
- **No session-label fan-out yet.** Element tokens are
  snapshot-scoped, so the observe→act→verify loop does not need a
  named session; the label is forwarded to lifecycle tools only.
  Multi-call session semantics (cursor/recording/config) are a later
  refinement if a consumer needs them.

## Consequences

- `src/cua/` is additive: nothing existing routes through it, and no
  existing caller changes behaviour. The package's public `exports`
  map is unchanged — the module is reachable for consumers that opt in
  via source import until a release decision exposes it.
- Real-host qualification is explicitly **out of scope** for this ADR:
  it requires the #636 execution-boundary qualification (independent
  deadline enforcer, non-escape containment) that does not yet exist.
  `verification` fields say `automated test`/`implemented` accordingly.
- If a future ticket qualifies a real-host lane, the capability table's
  `verification` values are the single place that honesty upgrade
  happens — the code paths do not change.
- Known gaps named honestly: the CLI envelope shape
  (`structuredContent` vs bare payload) is handled by tolerant
  unwrapping because the exact `cua-driver call` stdout contract is
  version-dependent; `window_owner_pid_mismatch` surfaces as a driver
  refusal the adapter passes through rather than re-interpreting;
  `delivery_mode` is not exposed in `CuaAction` at all — foreground
  delivery cannot be requested even by `allowRestricted`, because it
  is `permission-required`, not `restricted`.
