# Execution-mode product contract

- Decision: [ADR-0003](../../docs/adr/0003-ae-execution-modes.md)
- Tracking: [#97](https://github.com/ido-bata/ae-a8n/issues/97), [#98](https://github.com/ido-bata/ae-a8n/issues/98), [#99](https://github.com/ido-bata/ae-a8n/issues/99)
- Status: **proposed**. None of the target-mode commands below is implied to exist in alpha.2.

## User-facing outcomes

**US1 — Quick local automation.** After normal installation, a developer can explicitly connect to AE running in their interactive user session, read its version and execute named supported operations. The connection reports whether it owns or attaches to the AE instance. It never quits an attached instance. It makes **no non-interference guarantee**.

**US2 — Unattended isolated testing.** A test runs against AE on a dedicated separate host/VM, not the console desktop. After documented one-time host setup, invoking a test from a clean npm consumer requires no sudo, login switching or TCC approval on each run. The controller receives report, trace, artifacts and a reliable cleanup verdict. Lack of host proof causes refusal.

**US3 — Safety and recovery.** Refuse an unproven target; no automatic consent dialogs; no cross-user fallback; no duplicate dispatch after an uncertain timeout; no silent process abandonment or unsafe quit. Operator can inspect/recover a quarantined run with a named target identity. Existing [#95](https://github.com/ido-bata/ae-a8n/issues/95) remains a prerequisite for partial-launch safety.

**US4 — Generic consumers.** ae-test and Aulymo use published immutable package bytes, same named extension API and trace/report schema. Aulymo-specific adapters remain downstream; no project-specific names in ae-a8n.

## Capability contract

Each transport reports, rather than infers: execution mode, host OS/user/session, target AE identity, ownership evidence, whether calls require GUI delivery, whether console non-interference is proven, and which host operations/extensions are implemented. `unproven` never means `proven`.

A local AE in-process proof does not establish a remote broker, desktop isolation, robust startup or recovery. A separated host by construction does not alone prove which instance of AE receives a command.

**Confirmed deltas (#507, resilient-operation-control §3.2).** The execution side now has its own durable store — `ae-a8n.execution/v1` in the session directory, written only by the driver — recording every dispatched request's lifecycle (`in-flight` → `settled`/`timed-out`/`unknown`) with its operation contract fields (effect class, effect scope, transport). It is joined to the observation store by `epoch` + request id and is the authority for "was this request ever settled"; the observation store never records execution intent. On an epoch handoff (rebuild/relaunch), requests the previous generation left unresolved reconcile to `unknown` — visible, never silently settled and never resent. Each operation resolves a public contract before dispatch (`operationContract`): effect class, UNKNOWN-hold scope (`target`/`session`/`shared-resource`), candidate transports, result oracle and permissions; undeclared methods get the conservative default. An UNKNOWN outcome carries a typed continuation verdict (`unknownContinuationFor`): same-target reads may continue under `target` scope, session mutations hold under `session` scope, shared-resource operations hold under `shared-resource` scope — the non-resend principle is unchanged. Trace rows carry `requestId` and `epoch` as first-class fields so the attempt ledger joins both stores without parsing `args` (FR-07 skeleton).

**Confirmed deltas (#510, resilient-operation-control §UNKNOWNの影響範囲と継続条件/AC-09).** The continuation verdict is now enforced at dispatch, not only reported: while any request sits in `unknown` state, a mutation whose effect scope the hold covers is refused before anything is sent (`UnknownScopeHoldError`, code `A8N-UNK-001`, with `nextActions`). Coverage is conservative where the record cannot prove independence — a `session` or `target` UNKNOWN holds every mutation (the contract records no target identity, so no mutation is provably independent of a target UNKNOWN), a `shared-resource` UNKNOWN holds only operations in that scope, read-only operations always continue (reconcile reads must stay possible), and `app.quit` is exempt so a held session can still be left. `timed-out` records inside the live epoch do not hold — a late result may still arrive; they become `unknown` at the next epoch handoff and hold from then on. The release is the consumer's authorized disposition: `ae.pendingRequests()` lists the unproven requests and `ae.acknowledgeUnknown(requestId, "reconciled" | "discarded")` transitions exactly that `unknown` record — `reconciled` when an authoritative readback or recorded result proved what happened, `discarded` when the affected work copy was abandoned or regenerated from a known state. Only `unknown` records transition (settled/timed-out/in-flight/acknowledged refuse), the disposition is durable in `execution.json` (`resolution` field) and traced (`session.unknown-acknowledge`), and the request's true outcome stays unproven — the disposition releases the hold, it never rewrites history.

**Confirmed deltas (#508, resilient-operation-control §3.3/FR-05).** Launch readiness is decomposed into five independently recorded stages — `process-identity`, `gui-observation`, `bootstrap-injection`, `transport-handshake`, `workload-prerequisite` — reported per launch on the `session.launch` trace row (`readinessPath` + `readinessStages`, success and failure alike). `gui-observation` is always `not-required` at launch: no window appearance gates readiness, and GUI-free operations reach `transport-handshake` on a headless or still-drawing target. Readiness is proven only by a handler response within the deadline (PoC-B: `DoScriptFile` fired 0.5–4.7s after `open` succeeded 4/4 because AE's event queue holds the call until the handler registers); the `vmmap` plugin-image probe is an input to `bootstrap-injection`, never a readiness verdict — no path injects or declares ready on `map=loaded` alone. Each delivery path declares a profile (`TRANSPORT_PATH_PROFILES`): script-invocation is the default path (measured p50 ≈ 184ms, not block-resistant), the in-AE dispatcher is the block-resistant path for long waits and monitoring (p50 ≈ 313ms, survives a blocked AE main thread), and native-channel stays declared-but-unmeasured. The session's single transport bind is unchanged; switching paths is permitted only for the same purpose, semantics and safety boundary.

## Bootstrap and transport security gate

These items are **release-candidate acceptance conditions**, not a uniform
start condition for implementation work. Code that is independently
reviewable and fake/contract-testable — probe tooling, doctor/setup
detection, dispatcher plumbing behind explicit opt-in, dedicated-host
foundations — may be implemented and merged while the real-host facts
below remain `unproven`. What may not happen is *claiming* the gate is
passed, shipping the path as ready, or blocking unrelated work on it.

Real-host prerequisites surface to users through doctor/setup detection
and honest `UNKNOWN`/`unproven` states — never through silent permission
changes, automatic installs, or fake green.

1. On both supported OSes, establish whether AE 2026/2027 runs an AE-specific, user-installed `Scripts/Startup` entry without administrator privileges or a particular terminal. Test fresh startup, restart, disable/uninstall, and denial by AE preference or organizational policy. One-time explicit human permission is allowed; per-call consent or elevation is not. Known prerequisite gates observed on macOS (2026-11-16, `docs/evidence/g0-startup-2026-11-16`): the AE scripting component must be installed, and "Allow Scripts To Write Files And Access Network" must be enabled per AE version; both are human consent actions the product must detect and explain, not perform.
2. POSIX directory modes and a random token are **not** same-user isolation. Define the local channel threat model, including other processes with the same UID, and verify Windows ACLs separately. Do not advertise a secure transport until its claimed trust boundaries are proven.
3. Schedule polling at idle **and** during a representative AE render. Record CPU overhead, lag, modal/nonresponsive outcomes and absence/presence of focus changes. `UNKNOWN` is not evidence of no effect. Never automatically retry a possibly claimed operation.
4. The in-AE dispatcher is an execution transport, **not** evidence of AE process ownership. Startup/provisioning and local dispatch do not prove dedicated-host non-interference or authenticated remote jobs.
5. Process termination, connection targeting and per-operation authorization are separate authorities (#145). A dispatcher session binds to the answering `instance` and addresses requests to it; reconnect may pin a previously observed instance and is refused on mismatch. When multiple AE instances share a channel, heartbeat contention may only cause fail-closed refusals — never a guessed target; separate `channelDir`s are the supported multi-AE arrangement, and untargeted (legacy) requests carry no binding guarantee. Operations that an owned session performs by default (`ae.call`, `hostEnvironment`, menu commands) require an explicit `authorization` grant on an `attached` session; the grant is caller-side recorded consent (the host does not authenticate it), is snapshotted at launch, never promotes ownership, never permits quitting, is reported in `ae.capabilities()`, and ends with the session. `unknown` ownership is never authorized by a grant — an unproven target stays fully restricted.

## Acceptance / verification

1. **Proof #98**: Read-only `app.version` twice against one running AE, no per-call Apple Event; timeout/duplicate/unknown method never triggers execution. Fake/Node tests and separate macOS/Windows real-host evidence.
2. **Library #99**: Normal-user install/reconnect succeeds twice on macOS and Windows. Session ownership, wrong-target refusal, intentional error, trace, frame output and exit cleanup are verified. No fixed UID, local checkout or terminal brand.
3. **Remote #99**: Dedicated-host unattended command succeeds from a different controller; host refuses wrong signed agent/job; no console disturbance, duplicated execution or unauthorized writes; disconnect/quarantine measured.
4. **Consumer #99**: ae-test #19 and Aulymo #332/#333 use the same published bytes and exercise an actual static extension operation; both success and failure are observed.
5. **Release gate**: No `latest` promotion without the managed evidence gate (#63/#75) bound to the exact candidate. Unsupported or experimental paths remain documented and disabled by default; declared-unverified platform scope stays inside the owner-approved guarantee boundary.

Existing [isolated AE spec](../isolated-ae/spec.md) remains the record of the original same-machine test-user requirement. ADR-0003 supersedes its *default execution assumption*, **not** the requirement for proven non-interference or the need to investigate optional same-machine isolation.
