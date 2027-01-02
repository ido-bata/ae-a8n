# Changelog

## 0.9.0

Feature release on the `release-0-9-0` train: the **in-AE receiver
route extends to Windows**. The same driver-owned plug-in channel
that 0.8.0 qualified on macOS now builds as `A8NReceiver.aex` from the
shared `receiver/` sources on MSVC, installs through a managed
per-version installer, and serves attached and owned one-shot routes
on win32/x64 — together with the install-provenance and
reclaim-evidence hardening the 0.8.0 acceptance review required.

Publication scope: macOS arm64 (AE 26.5.3x9) and Windows x64
(AE 2026 26.5.4x3). Real-host evidence is bound to the 0.9.0
candidate on both platforms for the routes listed under
"Verification". Windows ARM64, macOS x86_64 and other AE versions
remain unverified — the same scoped-guarantee pattern as 0.8.0. The
GUI automation surface stays experimental with per-capability
verification levels unchanged.

### Added

- **Windows plug-in build** (#760, `receiver/build-windows.ps1`):
  compiles the shared `receiver/src` sources with MSVC (Visual Studio
  2022 C++ toolset located through vswhere), runs the AE SDK PiPL
  pipeline, links `A8NReceiver.aex`, and emits
  `A8NReceiver.artifact.json` binding os/arch/protocol/version to the
  binary SHA-256 — the same attestation contract as the macOS build.
- **Windows attached route** (#761): the `in-ae-receiver` transport is
  qualified on win32/x64. The artifact manifest is mandatory, the
  bound target must be a proven same-install `AfterFX.exe` whose
  kernel creation identity matches the plug-in's own reading, and
  every entry point re-checks platform/arch qualification.
- **Managed Windows installer** (#729, `receiver/install-windows.ps1`):
  `install`/`verify`/`uninstall`/`restore` manage `A8NReceiver.aex`
  under each AE version's registry-declared `PluginInstallPath`. The
  deployed trio (`.aex` + `.artifact.json` + `.ae-a8n.json` marker) is
  verified and replaced as a unit; pre-update generations are
  preserved as provably-ours retained trios; any census failure, AE
  process, ambiguous target or unproven foreign bytes refuses before
  a single byte changes.
- **Windows owned one-shot route** (#730): a PowerShell job holder
  creates a named Job Object with `KILL_ON_JOB_CLOSE` and starts
  `AfterFX.exe` suspended inside it with `-noerr` and a private
  channel environment; job membership and kernel birth identity are
  proven before resume, and reclaim terminates the job only on a
  matching pid + FILETIME proof with a fresh post-stop census.
- **Windows real-host acceptance harness** (#721,
  `scripts/windows/`): `realhost.mjs` and `nonresend.mjs` drive the
  packed consumer against real After Effects on Windows and record
  per-run evidence JSON (jobs, scenarios, pre-existing census,
  non-interference verdict).

### Fixed

- **Install provenance and reclaim evidence** (#766/#768/#772): the
  installers refuse to delete or roll back bytes they cannot prove
  are ours, retained-generation proof accepts legacy short-hash
  entries, install staging is atomic, the owned watchdog's startup is
  confirmed before spawn proceeds, and ledger entries require a
  terminal proof before evidence is released — closing the
  counterexamples the 0.8.0 acceptance review found.
- **Receiver transport and watchdog hardening** (#730/#761 audits):
  channel target identity is compared losslessly, the Windows launch
  census binds only proven same-install processes, staging enforces
  the same census contract as official placement, and an unavailable
  process census degrades the prior-owned check instead of
  deadlocking reclaim.

### Verification

Real-host acceptance for this candidate ran through the public API on
both qualified platforms — evidence in the linked issues and
`docs/evidence/`:

- **Windows (uuu-win, AE 2026 26.5.4x3, win32/x64)**: owned launch →
  jobs → deadline-bounded return → identity-bound reclaim → next-job
  success; attached-route round-trips; killed mid-flight job runs
  exactly once under the non-resend oracle; non-interference with
  pre-existing AE processes on every run ([#721](https://github.com/ido-bata/ae-a8n/issues/721)).
- **macOS (arm64, AE 26.5.3x9)**: unchanged from 0.8.0 — one-shot job
  and reclaim, deadline UNKNOWN, response-loss exactly-once,
  quarantine auto-stop and next-job success ([#675](https://github.com/ido-bata/ae-a8n/issues/675));
  the 0.9.0 candidate re-verifies the qualified route on the final
  pack.
- **Consumer path**: the packed 0.9.0 tarball installs into an
  isolated consumer and its manifest/receiver artifact identity is
  checked against the candidate before host runs.

### Known limitations

- **Qualified receiver matrix is darwin/arm64 and win32/x64 only.**
  Windows ARM64 has no build or evidence and is refused; macOS
  x86_64 has no verified build; other platforms are unqualified.
- **AE version coverage.** Verified on AE 26.5.3x9 (macOS arm64) and
  AE 2026 26.5.4x3 (Windows x64); other AE versions are unverified
  until a run binds evidence to them.
- **Windows owned route scope.** Job Object containment covers the
  `AfterFX.exe` census; it cannot prove the absence of helpers a
  non-cooperating application might start. The shared MediaCore
  directory under `Program Files` remains out of scope — it needs
  elevation and separate owner approval.
- **Receiver job model** — unchanged from 0.8.0: a claimed job runs
  to completion inside AE; there is no in-band cancel, and recovery
  from a wedged job is quarantine → bounded auto-stop → relaunch.
- **Plug-in build is operator-side.** `receiver/build.sh` /
  `build-windows.ps1` need an operator-supplied AE SDK
  (`AE_SDK_ROOT`) and, on Windows, Visual Studio 2022 C++ tools; the
  npm package ships sources and installers, not prebuilt binaries.
- **GUI surface verification is per-capability** — unchanged;
  unverified ops remain experimental.
- **Deferred.** ae-test conformance/provenance follow-up
  (ae-test#216), remaining #693/#631 recovery corners, and
  parent-issue acceptance reviews stay open; none is a declared
  0.9.0 guarantee.

## 0.8.0

Feature release on the `release-0-8-0` train: the **product-bundled
in-AE receiver** — a driver-owned AEGP plug-in plus `HostTransport` that
runs developer scripts inside an already-running After Effects through
a private file channel — together with the admission, supervision and
recovery hardening needed to make that route safe on a shared Mac.
Real-host acceptance on macOS AE 26.5.3x9 (arm64) covers the public
launch path end to end: one-shot job and immediate reclaim, deadline
return as UNKNOWN, response-loss exactly-once, quarantine auto-stop of
the owned instance, and next-job success on the same channel.

Publication scope: **macOS-first**. Real-host evidence is bound to the
candidate on macOS AE 26.5.3x9 (arm64) for the routes listed under
"Verification". Windows real-host evidence for this candidate is
**unverified and declared** — the same scoped-guarantee pattern as
0.7.0 — and the in-AE receiver has **no Windows implementation**
(`available()` is false off-darwin; Windows receiver work continues as
#721/#729 follow-ups). The GUI automation surface stays experimental
with per-capability verification levels unchanged.

### Added

- **In-AE receiver transport and plug-in** (#728, `src/driver/receiver/`,
  `receiver/`): `AfterEffects.launch({ transport: { kind:
  "in-ae-receiver" } })` binds to a running AE through a per-session
  channel directory — no socket, no standing endpoint, no second
  host-script implementation. Jobs are the driver's ordinary per-request
  entry scripts; the plug-in claims at most one job per idle-hook
  dispatch, stamps channel-stamped state records, and publishes terminal
  verdicts. `receiver/build.sh` builds `A8NReceiver.plugin` against an
  operator-supplied AE SDK and emits `A8NReceiver.artifact.json`
  (os/arch/protocol/version → executable SHA-256); launch-time
  attestation refuses mismatched or pre-attestation plug-ins (#729).
- **Channel security** (#729/#740/#746): fresh channel id + 256-bit
  token per `launch()`, owner-only file permissions verified on both
  sides, plug-in activation bound to an explicit channel `target`
  (pid + process start time) so an env-less or foreign instance stays
  inert, and CAS revoke/rotate on disconnect.
- **Owned one-shot instance** (#742/#744/#748):
  `InAeReceiverTransport({ ownedInstance: true })` spawns a dedicated
  AE via `open -n -g --env` on a private channel, suppresses AE startup
  error UI (`-noerr -ApplePersistenceIgnoreState YES`), arms an
  identity-bound orphan watchdog before spawn, and terminates only the
  proven (pid, start-time, executable) process — the user's own AE is
  never targeted.
- **Unrecovered-job quarantine and requalification** (#730/#740): an
  in-flight job past `expiresAt + inFlightDropGraceMs` with no
  channel-bound terminal record quarantines the transport — every
  invoke refuses until `requalify()` proves late recovery or
  generation loss, which rebinds under fresh channel credentials.
- **Automatic stop after quarantine** (#752): on the owned route a
  quarantined job gets a bounded late-terminal window, then the owned
  instance is terminated through the identity-bound path and the next
  launch reconciles the ledger against owner-process loss (#750).
- **Managed plug-in installation** (#754, `receiver/install.sh`):
  POSIX install/verify/uninstall into the approved shared MediaCore
  placement with manifest+marker attestation, ours-proof refusal of
  foreign bundles, retained-copy preservation on update, and refusal
  while any AE process runs.
- **Admission and route qualification** (#636 and followers): native
  debug admission wired through route gates, per-runner-agent deadline
  watchdogs, bounded terminal lanes, launchd persistence audit, and
  route records that qualify only on real evidence.
- **U4 independent oracle** (#682): real-host acceptance readback
  outside the bridge — disposable comp, operation id/generation/target
  binding, duplicate-zero judgement, UNKNOWN preserved across response
  loss.
- **Cua diagnostics** (#722/#723/#727): installed-version and
  observation-capability diagnostics for the optional Cua backend;
  still not a qualified public operation path.

### Fixed

- **Receiver correctness on real AE**: JSON parser no longer drops a
  character at each buffer grow (#736), heartbeat `buildSha256` now
  hashes the plug-in's own image instead of the AE binary (#737),
  receiver transport selections are exempt from builtin-host admission
  on every platform (#734), ledger entries bind to owner pid + start
  time so resolution never infers generation loss (#750), and
  `closureVerdict()` gives consumers a durable post-close verdict
  instead of the `quarantine() === null` false-zero.
- **Owned-instance lifecycle**: watchdog owner binding degrades safely
  when the process census is unavailable (#748), orphan reclaim fires
  on caller death (#744), and AE's crash-repair/Resume dialogs are
  suppressed for owned instances only.
- **Supervision and recovery**: macOS GUI observation moved off the
  main thread (#687), stale worker events fenced to their generation
  (#687/#698), quit-loss produces structured evidence (#686/#689),
  dispatch gates behind same-generation timed-out windows and never
  releases a hold on another request's result (#693/#709/#712),
  storage shortfall (ENOSPC/EDQUOT) is diagnosed on session write
  paths (#696/#704/#705/#711), Windows helper/invisible windows no
  longer false-block (#329/#663), session-open platform consistency
  and redundant Windows spawn removed (#702/#703/#706/#707), and the
  in-AE receiver route is admitted as `attached` ownership with
  launch `authorization` pass-through (ae-test #207/#209/#210).
- **Timeline and admission probes**: ruler locator productization
  progress (#603/#660/#664/#670), scrub permits can no longer
  authorize exploratory axis mutations (#671), readiness probes no
  longer early-abort on startup `-609/-600` states (#631 work), and
  first-delivery paths that could forward to an existing AE are
  refused at the public entry (#725).

### Verification

Real-host acceptance for this candidate ran on the common Mac against
AE 26.5.3x9 (arm64) through the public API only — evidence in
[#675](https://github.com/ido-bata/ae-a8n/issues/675) and
`docs/evidence/`:

- one-shot: owned launch → job → `close()` reclaims the owned pid in
  ~0.7 s, ledger empty, `closureVerdict: clean`, user's AE untouched;
- deadline: `timeoutMs` returns UNKNOWN inside budget (measured
  overshoot +0.3–3.8 ms on 20 ms budgets; +5 ms adopted as the
  sub-100 ms regression bound);
- B1 response loss: SIGSTOP mid-job → UNKNOWN → SIGCONT → independent
  marker oracle shows exactly-once, no resend, next job succeeds;
- B2 stop/reclaim: production-default quarantine (~67 s) → owned
  instance auto-stops (+3.3 s) → relaunch on the same channel →
  next job succeeds; orphan watchdog reclaim verified on caller kill;
- consumer path: ae-test real CLI (`verify.spec.mjs`) passes on the
  qualified `in-ae-receiver` route (extension round-trip, exception
  recovery, deadline return, next job);
- distribution: `receiver/install.sh verify` attests the deployed
  bundle SHA-256 against the build manifest at the approved MediaCore
  path.

### Known limitations

- **Windows lane.** No Windows real-host evidence for this candidate;
  declared in the package description, README and this changelog.
  The in-AE receiver is macOS-only in this release — Windows receiver
  build/load/job-ownership work is tracked under #721 and the
  Windows side of #729, both still open.
- **Attached vs owned receiver.** The default receiver route attaches
  to a running AE and never owns or quits it; `app.quit` follows the
  driver's normal ownership rules. The owned route
  (`ownedInstance: true`) is the one-shot development path — it
  spawns, attests, and reclaims a dedicated instance, and is verified
  on macOS only.
- **Receiver job model.** A claimed job runs to completion inside AE;
  there is no in-band cancel. `expiresAt` bounds unclaimed pickup,
  and recovery from a wedged job is quarantine → bounded auto-stop →
  relaunch, not mid-job termination.
- **Plug-in build is operator-side.** `receiver/build.sh` needs an
  operator-supplied AE SDK (`AE_SDK_ROOT`); the npm package ships the
  sources and the installer, not a prebuilt binary. arm64 macOS is
  the only built/verified target.
- **GUI surface verification is per-capability** — unchanged from
  0.7.0; unverified ops remain experimental.
- **Deferred.** #721 (uuu-win real job), #722 (Cua public operation
  path), remaining #693/#631 recovery corners, and parent-issue
  acceptance reviews stay open as follow-ups; none is a declared
  0.8.0 guarantee.

## 0.7.0

Feature release on the `release-0-7-0` train: Resilient Execution
(Program #337, Plan A) — per-operation contracts with declared effect
scope, durable supervision with independent observation axes, UNKNOWN
non-resend enforcement, a bounded modal-recovery ladder, and a gated
GUI surface covering panels, workspace, timeline, menus, input and
recording. The GUI surface ships experimental: every capability
reports its own support and verification level through a
`*Capabilities()` report, and mutations pass fail-closed gates. The
machine-readable guarantee boundary is
[`docs/evidence/guarantee-boundary-matrix.json`](https://github.com/ido-bata/ae-a8n/blob/main/docs/evidence/guarantee-boundary-matrix.json);
most GUI ops are `automated test` verified — real-host reach is
recorded per row, never assumed.

Publication scope: the release is staged under `next` and promoted to
`latest` through the managed evidence gate. `latest` carries an
owner-approved scoped guarantee — macOS real-host acceptance is bound
to the candidate, the GUI surface stays experimental, and Windows
real-host evidence for this candidate is unverified and declared rather
than claimed.

### Added

- **Operation contract and execution store** (#507,
  `src/operations/`): operations declare purpose, required
  capabilities, candidate paths, effect class and scope
  (`target`/`session`/`shared-resource`), target, authorization,
  result oracle and budgets. An `unknown` outcome holds mutations in
  its scope until the consumer dispositions it via
  `ae.acknowledgeUnknown()` (`A8N-UNK-001`); reads and `app.quit` are
  never held. Execution facts live in a separate request store joined
  to supervision state by session epoch and request ID.
- **Supervision independent axes** (#507): the durable
  `ae-a8n.supervision/v1` document now carries per-capability axes —
  process identity, ownership, isolation, authorization,
  readiness/transport, observation, hygiene and requests — alongside
  the phase enum, plus a monotonic `revision`, session `epoch` and
  monitor `fencingToken`. Stale writers are refused; readers never
  mutate.
- **In-execution supervision notification** (#507): blocking evidence
  reaches in-flight calls during the invoke and result waits instead
  of only surfacing at timeout.
- **Per-path readiness** (#508, `src/operations/readiness.ts`):
  process identity, GUI observation, bootstrap injection, transport
  handshake and workload prerequisites are evaluated separately;
  GUI-free operations no longer require an AE window.
- **Modal recovery ladder** (#510): a launch-time `modal-blocked`
  result on a host with spawn provenance autonomously runs one bounded
  terminate → rebuild (AppStates scrubbed) and re-verifies ownership;
  consent/data classes and unproven ownership return typed failures
  whose `nextActions` name the authorized path. Key-injection
  auto-dismiss is not part of the contract.
- **AX-invisible dialog press — bounded pixel press** (#552,
  [ADR-0010](https://github.com/ido-bata/ae-a8n/blob/main/docs/adr/ADR-0010.md)):
  OCR word boxes are mapped through the census frame to display
  points and pressed via `CGEventPostToPid` — no focus steal, no
  cursor move, no session tap. The gate requires a measured
  auto-safe class, an OCR candidate uniquely matching an allowed
  label, `owned` census attribution, in-lease frame revalidation, a
  single click and post-action re-observation.
- **Dialog perception substrate** (#462): dialog surfaces are read
  as the union of AX, the WindowServer census and OCR, including
  census-only windows AX cannot see; unreadable surfaces are recorded
  honestly rather than guessed.
- **GUI surface (experimental, capability-gated)**: `ae.panels()`,
  `ae.windowOps()`, `ae.workspace()`, `ae.menuBar()`,
  `ae.dockedPane()`, `ae.timeline()`, `ae.effectControls()`,
  `ae.renderQueue()`, `ae.contextMenu()`, `ae.fileDialog()`,
  `ae.projectDialog()`, `ae.compView()`, `ae.dragDrop()`,
  `ae.input()`, and `ae.record`/`ae.evidence()`. Each exposes a
  `*Capabilities()` report; mutations pass fail-closed gates
  (census/AX attribution, ownership, UNKNOWN-scope hold, per-class
  input authorization). See specs
  `panel-interaction` / `workspace-editing` / `ime-input` /
  `gui-evidence` for the contracts.
- **Input authorization** (#596): callers can now supply
  `GlobalInputAuthorization` (`session` or `target` kind) so
  session-stream and shared-state input ops that previously refused
  unconditionally become reachable through the public path; the
  darwin `InputPoster` gained the mouse channel.
- **Attach GUI observation** (#598): attach sessions get a
  read-only GUI observation target.
- **Menu-bar vehicle** (#578–#580): a compiled menu-AX observe/invoke
  path with a scoped top-level menu allowlist.
- **Recording and render evidence** (#346): `ae.record` screen /
  display / window recording (ScreenCaptureKit on macOS), stills,
  render-frame artifacts, and same-run join of render and recording
  channels, with requested-vs-achieved fps and measured overhead
  reported honestly (`degraded` with numbers on breach).
- **Acceptance observability** (#433/#434, `src/observability/`):
  attempt ledger, teardown verdict and telemetry records used by the
  release-candidate acceptance runs.

### Fixed

- **Supervision correctness on real AE**: AX window enumeration under
  `UI elements` (#304), re-blocking on new evidence while `recovering`
  (#309), AX-invisible modal detection through consecutive
  unaccounted census windows (#321), startup AX grace for transiently
  empty AX trees (#322), per-pid census attribution under
  multi-install AE (#330/#332), transport re-staging after verified
  rebuild (#313), Windows install-scoped census (#323) and bounded
  probe timeouts with honest `unknown` (#324).
- **Result-timeout ordering** (#571): a genuine result landing after
  the caller's deadline now surfaces `TimeoutError` and reconciles
  explicitly during the grace window instead of being silently
  adopted; `timeoutMs` is a real latency bound.
- **Quit and lifecycle blockers**: fail-fast quit on unsaved changes
  (#443), untitled-project window residue (#464), invalid-object
  guard on AE 27 (#471), and quit-blocking modal classification with
  bounded dialog reading (#481).
- **Attach-only transport**: refused attach/adoption no longer leaves
  the transport "launched", and GUI observation for attach sessions
  is read-only (#598).

### Known limitations

- **GUI surface verification is per-capability.** Most GUI ops are
  `automated test` verified against the in-repo fake host; rows
  marked `verified on real host` in the guarantee-boundary matrix are
  the proven subset. Treat unverified ops as experimental — do not
  build unattended automation on them yet.
- **Windows lane.** Supervision observation is implemented for
  Windows, but no Windows dialog class is measured safe to press,
  helper/invisible windows can still false-block (#329, open), and
  Windows real-host evidence for the 0.7.0 GUI surface is absent. The
  gap is declared in the package description, README and this
  changelog; `latest` promotion is allowed only through that declared
  scoped guarantee.
- **Modal coverage is bounded.** Auto-press covers measured
  auto-safe classes only; consent/data classes and unproven
  ownership escalate to typed `needs-human`/refusal by design.
  AX-invisible end-to-end recovery and OS permission-denial
  scenarios remain environment-structural non-passes in RC
  acceptance; the pixel-press components are individually verified
  (#552 evidence) but organic composite firing is unproven.
- **Deferred to the next train.** Timeline ruler productization and
  remaining #509/#603 GUI-input work are not in this release.
- **Observation gaps that fail closed, not wrong.** win32 dispatcher
  sessions, native-channel sessions (both OS) and the win32 detached
  supervisor report supervision `unavailable` rather than guessing;
  macOS detached supervisor real-host continuity is unverified.

## 0.6.0

Feature release on the `release-0-6-0` train: GUI Supervision (Epic #278)
— durable, platform-native observation of an After Effects instance that
is blocked by a dialog or otherwise unable to answer, with honest state
reporting, measured safe recovery, verified rebuild, and read-only
surfaces for CLI/MCP/VSCode consumers.

### Added

- **Supervision contract and durable state** (#280): platform-neutral
  `SupervisionReport` / `SupervisionStateDoc` (`ae-a8n.supervision/v1`),
  phases `init → running → blocked → recovering → resumed` plus
  `needs-human` / `quarantined`, observation health
  `ok / degraded / unavailable / monitor-lost`, monitor lease with
  heartbeat and takeover, and `supervision.json` as the single durable
  document every consumer reads.
- **`ae.supervisionState()`** and **`ae-a8n supervise`** (#287): the API
  and a read-only CLI report the same durable state. Absent, corrupt or
  stale state is reported as `unavailable`/`monitor-lost`, never as a
  fabricated healthy report. `ae-a8n supervise --watch` streams
  transitions; `ae-a8n doctor --session-root` adds `A8N-SUP-001`…`004`
  diagnostics.
- **Detached supervisor** (#295): `startDetachedSupervisor()` spawns an
  observation-only OS process that keeps the monitor lease and heartbeat
  after the request-issuing process exits. It holds no GUI mutation
  authority; duplicate starts are lease-safe; parent death is detected
  as `monitor-lost`.
- **macOS GUI probe** (#281): per-instance observation combining the
  WindowServer census with Accessibility evidence — real dialog
  structure, normal windows distinguished from blocking surfaces,
  degraded reporting when AX cannot enumerate what WindowServer sees.
- **Windows GUI observation** (#282): Win32 window census plus UI
  Automation structural extraction in a PowerShell probe, matched to
  the target pid / process identity / Windows session, with census-only
  degraded fallback. Observation is read-only.
- **Windows GUI recovery foundation** (#283): `WindowsGuiRecovery` with
  the same lease / audit / pre-action revalidation contract as the macOS
  path — UIA `InvokePattern` first, coordinate fallback at the element's
  own frame, `GuiRecoveryError` before mutation vs `GuiMutationError`
  after an attempted press, attached sessions structurally refused.
  **No Windows dialog class is registered as auto-pressable**: every
  blocking Windows window resolves to report-only / quarantine /
  human-required until measured on a real host.
- **Dialog taxonomy v2** (#284): evidence-tiered recovery classes with
  structured dialog content; only measured classes are pressable.
- **Verified session rebuild** (#286): `AfterEffects.rebuild()` relaunches
  only after proven owned process loss — launch provenance, pid + start
  time / creation identity re-proof, single-instance and session checks,
  live-monitor-lease check — then re-verifies ownership and transitions
  supervision `recovering → resumed`. Pending requests are reconciled
  from result files only; nothing is resent. Attached or unknown
  ownership refuses before any spawn.
- **Transport re-staging after rebuild** (#313): dispatcher activations
  bound to the crashed pid are re-staged through the recorded session
  activation index and per-channel provenance; the rebuild report lists
  each transport as `not-required` / `restaged` / `failed` / `unproven`
  instead of claiming capability it did not prove.
- **Dispatcher / native-channel attestation** (#294): owned dispatcher
  activation records `provenance.json` (pid, start time, Windows creation
  identity, GUI session) bound to the heartbeat identity; attach sessions
  attest pid/session only while provenance, heartbeat binding and the OS
  census all agree — multiple AE instances, PID reuse or session moves
  fail closed. Native-channel state carries an optional pid.

### Fixed

- **macOS window enumeration** (#304): AE exposes windows under
  `UI elements` (e.g. `AXLayoutArea`), not the `windows` class; a healthy
  AE was permanently classified `axSuspect` and reported blocked.
- **Recovery-phase observation** (#309): a new blocking window raised
  while the session sat in `recovering` was swallowed; differing
  blocking evidence now re-enters `blocked` without flapping on
  identical evidence.
- **Timeout-path integration** (#285): blocking is detected before the
  invoke deadline, recovery transitions are recorded, late results are
  matched to their request, and UNKNOWN requests are never resent.
- **Census attribution scope** (#294/#300): macOS census fallback is
  restricted to transports that provably execute inside a local AE
  dispatcher — caller-supplied, fake or remote transports cannot be
  attributed to an unrelated local AE.

### Known limitations

- Windows GUI *observation* and the recovery/mutation *machinery* are
  implemented and contract-tested, but no Windows dialog class is
  measured safe to press; Windows supervision observation coverage and
  real-host behavior are verified per the release evidence record.
- `ae.supervisionState()` reflects the durable report; consumers that
  need supervision to outlive a single request process use
  `startDetachedSupervisor()` (observation-only).
- Attached sessions are read-only: they never gain quit, press, recover
  or rebuild authority.

## 0.5.0

Patch-level release on the `release-0-5-0` train: ExtendScript host
script hardening merged after 0.4.0 (#265), plus the additive
`AfterEffects.attach` API (#269). The bridge contract is unchanged.

### Added

- **`AfterEffects.attach(options)`** (#269): an explicit attach-only path
  to an already-running After Effects. The default script transport is
  built attach-only — its `launch()` selects a census target and has no
  path to process creation — so a caller that only wants to connect can
  never spawn a second AE (the #99 double-launch defect). Target
  selection is fail-closed: `AttachTargetError` with `reason`
  (`not-found` / `ambiguous` / `wrong-session` / `unknown-target` /
  `unresponsive` / `unsupported`), no resend or retry. On Windows the
  script lane refuses (every delivery is an `AfterFX.exe -r` spawn);
  attach there uses `transport: "in-ae-dispatcher"` or a supplied
  transport. `launch()` / `resume()` / `close()` semantics are unchanged.

### Fixed

- **Attach-only hardening from release review** (#272): a refused attach
  or adoption no longer leaves the transport "launched", so a retry
  cannot fall through to the process-creating invoke path; a public
  `target.pid` that the selected transport cannot enforce is refused
  instead of silently ignored; on macOS a pinned attach requires the
  target to remain the single in-scope instance (delivery addresses the
  app bundle, not a pid); and attach-mode delivery re-proves the attached
  process immediately before each call so an exited target fails closed
  rather than letting `tell application` start a replacement. The host's
  direct-write result fallback now removes a partially published result
  file when the write reports failure.
- **Host script I/O validation** (#265): the ExtendScript host now
  rejects invalid result-file writes, honours `Project.close`
  cancellation instead of reporting success, and pre-validates text
  arguments, closing holes where a failed write or a cancelled close
  could be mistaken for a completed call.
- **Close-failure simulation narrowed to result writes** (#265): test
  fixtures no longer mask request-path failures, keeping the
  fake-host/real-host parity claim honest.

### Verification

- `verified on real host`: packaged consumer smoke
  (`scripts/check/consumer-smoke.js`, packed tarball → clean install →
  launch → handshake → project → diagnostics → close) passed against
  After Effects 2027 `27.0x78` on macOS arm64, and the same tarball
  completed a read-only attach smoke against a running AE 2027 on
  Windows (`ownership: attached`, quit=false). Evidence recorded on
  ae-a8n#99.
- The native-channel path remains `fake/mock only` (unchanged from
  0.4.0; real-host gate tracked by ae-devtools#223).

## 0.4.0

This is the `release-0-4-0` train: the opt-in native-channel mutation
path (`NativeProbe` intake against the ae-devtools plug-in channel) plus
the delivery-model and test-alignment work merged after 0.3.0.

**Verification boundary.** Everything the native-channel path does is
verified against a fake C++ intake (`probe_test --channel-server`) and
shared wire-case fixtures only — **fake/mock level, not real After
Effects**. Real-host verification of this path remains gated on
ae-devtools #223 and is not claimed here. The 0.3.0 real-host evidence
(packaged local E2E on macOS and Windows) covers unchanged code paths
and still stands on its own.

### Added

- **Native-channel client** (#238): `prepareNativeChannel`,
  `publishNativeRequest`, `awaitNativeResult`,
  `readNativeChannelState`, `defaultNativeChannelDir`,
  `updateNativeChannelAuthorization`, `nativeOperationRequiresConsent`,
  `reconcileItemComment` and the associated types are exported from the
  package root. Requests/results use the `ae-devtools/native-dispatch/v1`
  file contract with atomic publish, session/ownership checks, and
  `UNKNOWN` (never resent) semantics on missing or timed-out results.
- **Mutation consent and authorization** (#245, #247, #248, #249,
  #254, #256): the channel mints a `consentKey` alongside the request
  token; consent-gated mutations (currently `AEGP_SetItemComment`)
  receive a per-request HMAC-SHA256 proof over canonical scope
  (operation, request id, session, args, target) only after an explicit
  `NativeMutationAuthorization` grant covers session/operation/target/
  args. Uncovered mutations throw `ScriptNotSentError` before anything
  is published; `updateNativeChannelAuthorization` revokes or narrows
  future authority. Canonicalization and HMAC are pinned byte-for-byte
  by the shared `native-consent-vectors.json` fixture synced from
  ae-devtools `release-0-5-0` (`scripts/verify/consent-vectors.mjs`),
  including lone-surrogate rejection. Grant `args` patterns are partial
  deep matches, restricted to the consent-canonical domain.
  `reconcileItemComment` classifies read-back as `state-consistent` /
  `state-inconsistent` / `unobservable` — consistency is not causal
  proof of execution. ADR-0004 records the trust model: same-OS-user
  processes are inside the channel trust boundary; the MAC binds scope
  and proves key possession, not a particular code path.
- **Fault-injection interop coverage** (#256): all 14 shared
  `wireCases` run against the real C++ intake, including the
  `setcomment-error` and `null-itementry` fault modes from ae-devtools
  PR #352.

### Changed

- **Package metadata**: `package.json`, `A8N_VERSION` and
  `package-lock.json` now agree on `0.4.0`; the lockfile version had
  drifted at `0.2.0-beta.1` since the 0.2.0 prerelease.

### Fixed

- **Unserializable mutation args** (#243): arguments outside the
  consent-canonical domain are rejected as `ScriptNotSentError` before
  publication instead of producing an unverifiable request.
- **GitHub rulesets test** (#240): expectations track the
  `release-gate` required check.
- **Fixture sync** (#254): `scripts/verify/consent-vectors.mjs` fetches the exact
  base64 blob so `\uXXXX` escapes survive; fixture files are marked
  `-text` to prevent CRLF drift on Windows.

### Documentation

- **Dispatcher publish semantics** (#242): `docs/in-ae-dispatcher.md`
  now states that result publish is rename-preferred with an in-place
  fallback, why that converges to the same fail-closed `UNKNOWN`
  outcome as the native-channel contract, and that native-channel §5
  does not govern this transport.

## 0.3.0

Published as `latest` under an owner-approved limited guarantee: the
local script-invocation automation path is verified on real hosts on both
macOS and Windows (packaged-consumer E2E, 2026-11-18); the opt-in
dispatcher and isolated backend remain experimental — their unverified
scope is stated under "Not proven" and tracked in the open issues. This is
the `release-0-3-0`
train: the isolated-session hardening and packaged-consumer work merged
after 0.2.0, plus the delivery-model repair that reopened a release
branch after `release-0-2-0` closed. As a `0.x` version it is an
early-development release; the unverified scope — dispatcher and isolated
backend paths — is stated under "Not proven" rather than encoded in the
version number.

### Added

- **Packaged shared-root inspection** (#199): `ae-a8n doctor` and
  `recover` now report read-only diagnostics for the isolated-session
  shared root — stale jobs, orphaned results, interrupted publish
  temporaries and the agent banner — using the same trust rules as the
  repository harness (trusted uid from the agent banner, console-owner
  fallback, never the caller's uid). Packaged prune is intentionally not
  provided.
- **Isolated-session acceptance fixture** (#62): `examples/isolated-test.ts`
  ships in the tarball and verifies it really runs as the helper account
  (`--expect-user`, exit 3 before touching AE on mismatch) before running
  the minimal AE smoke. `docs/isolated-testing.md` §2.1 documents the
  runnable quickstart for npm consumers without a repository checkout.
- **GitHub Packages mirror** (#117): `scripts/github/packages-sync.js` +
  `github-packages.yml` mirror every npmjs-published version to
  npm.pkg.github.com with sha1 verification, idempotent skip, dist-tag
  reconciliation to npmjs pointers, and per-version probing (verified live:
  all five versions mirrored, `latest`/`next` match npmjs).
- **Guided grant/check loop** (#57): `grant-check.mjs` requests only
  missing permissions inside the helper session and re-probes until
  granted, with dialog routing printed before any request.

### Security

- **Session identity re-proof** (#59/T035, PR #194): every Apple Event
  send and every GUI recovery action re-reads the target session
  (uid/asid/kind/console owner) and refuses on mismatch, session loss or
  console flip.
- **Shared directory continuous proof** (#59/T036, PR #208): the session
  agent re-validates the sticky/writable contract of jobs/results/logs on
  every poll and refuses symlinked or decayed directories instead of
  silently repairing them mid-flight.
- **Job/result trust rules** extended in the packaged inspector to mirror
  the harness: lstat-only, real `.job.json`/`.result.json` matching,
  60-second temporary publish window, fail-closed ownership/mode checks.

### Changed

- **Delivery model repair** (#210/#215): `release-0-3-0` opened after the
  `release-0-2-0` merge left ticket PRs integrating into `main`;
  `release-gate.yml` (`pull_request_target`) will accept only the
  canonical train recorded in the `RELEASE_TRAIN` repository variable
  once it reaches `main`.

### Not proven in this version

- Windows real-host evidence for the dispatcher path, extension calls and
  `ae.call` remains absent. On the *script-invocation* transport, Windows
  local E2E passed on packaged 0.3.0 (AE 2027 / 27.0, 2026-11-18, two
  consecutive runs: owned launch, comp/layer/render, owned quit). On the
  isolated backend `ownership()` stays `unknown` and the package will not
  quit After Effects it did not start — that limitation is unchanged.
- The isolated-session end-to-end run on a real helper account has not
  completed; the new fixture exists but its real-session PASS is pending
  (#57 T026, #62 T076).
- AE 26.5 script-trust approval granularity is still unmeasured (#125).


## 0.2.0

Staged for the `next` dist-tag; `latest` stays on `0.1.0-alpha.0`. This is
the `release-0-2-0` train — the opt-in in-AE dispatcher transport with
static consumer extensions, its lifecycle CLI, and the packed-consumer
acceptance harness, on top of the isolated testing, capability handshake,
GUI recovery and session-marker work merged since `0.1.0-alpha.2`. As a
`0.x` version it is an early-development release: the API may change
before 1.0.0, and the scope without Windows real-host evidence is stated
under "Not proven in this version" rather than encoded in the version
number. A `latest` promotion still requires the cross-platform evidence
gate (#75).

### Added

- **In-AE dispatcher transport** (`transport: "in-ae-dispatcher"` selection,
  opt-in only): a human activates `activate.jsx` once per After Effects
  process and the dispatcher answers named operations over private channel
  files — no per-call OS automation, no silent fallback to script
  invocation. Ownership stays `attached`/unproven, timeouts stay UNKNOWN and
  are never resent, instance pinning refuses a different After Effects, and
  double activation is refused (`docs/in-ae-dispatcher.md`, ADR-0003).
- **Static extensions through the dispatcher** (#146): consumers declare
  extension modules, `ae-a8n extension build` produces the effective host
  script, and `AfterEffects.launch({ hostScript, authorization:
  { extensionMethods: true } })` exposes only the methods the dispatcher
  actually registered — verified against the heartbeat at launch and
  re-checked before every call. Staged-vs-active mismatches refuse the
  session; changes require reactivation (`specs/isolated-ae/contracts/extensions.md`).
- **Dispatcher lifecycle CLI** (#147): `ae-a8n dispatcher prepare`,
  `status`, `startup install|remove` — channel preparation, honest heartbeat
  reporting (`blocked`/`unknown` are never passes), and per-user
  `Scripts/Startup` registration that refuses foreign files and states that
  AE's execution of the entry is unproven.
- **Packed-consumer acceptance harness** (#148, #155):
  `scripts/check/dispatcher-acceptance.js` installs the packed tarball into a
  clean project, builds a consumer-side extension fixture through the packed
  CLI, and runs the dispatcher scenarios — handshake, editing, PNG render,
  extension call, authorization/pin refusals, UNKNOWN non-resend, safe
  shutdown — in a fake lane (always) and a human-gated real lane (`--project`
  fixture required; no heartbeat is `blocked`, never a pass). The real lane
  stages the extension host script into a dedicated `--channel-dir` (or a
  per-run temporary one), prints the matching `activate.jsx`, reuses a live
  heartbeat instead of asking for a second activation, and reports a
  machine-readable `A8N_RESULT` JSON where `blocked` exits 3 — never a pass.

### Fixed

- macOS could spawn two `After Effects` processes on launch and fail closed
  with `HostNotOwnedError` (#105, fixed by #106 via LaunchServices).
- `AfterEffects.launch` accepts `readinessTimeoutMs` (#124).

### Not proven in this version

- **Windows real-host evidence for the new paths is absent.** The
  dispatcher CLI, extensions, Startup execution and acceptance harness
  passed the packed-consumer real lane on macOS AE 26.5.3 (`26.5.3x9`,
  2026-11-17): handshake, edit, PNG render, extension call,
  authorization/instance-pin refusals, pinned reconnect and safe close,
  with `Scripts/Startup` auto-activation observed. No Windows real-host
  run exists for them.
- Extension methods via `hostScript` / `ae.call` are verified on real host
  only through the dispatcher path on macOS AE 26.5.3; on the default
  script-invocation transport they remain `fake/mock only`.
- Everything below `verified on real host` stays unproven against real AE —
  see `docs/consumer-acceptance.md` §4 for the recording format.

## 0.1.0-alpha.2

Published under the `next` dist-tag; `latest` stays on `0.1.0-alpha.0` until a
stable release is approved. This is the first version that carries the
isolated-testing surface on both platforms: the macOS session backend and the
Windows dedicated-host backend, behind one `ae-a8n` CLI.

Verified on macOS against After Effects 2026 (26.5x89, ja) and on Windows 11
(26.5x89, en) on 2026-10-21 (`docs/verification.md`, `docs/windows-verification.md`).
Windows: launch/install discovery (#17), process ownership (#40) and the session
marker (#44) are merged; menu commands, `hostEnvironment` and Undo/Redo were run
on a real host (#47).

On 2026-11-11 the isolated path itself ran on the Windows host twice: the
controller published a signed job over the channel, the in-session agent
started After Effects, built a comp and a text layer, rendered frame 0 and quit
the process it started (`docs/evidence/windows-2026-11-10/README.md`, update
section). That is `verified on real host` for **that basic path only**.

### Not proven in this version

Read this before treating a green run as more than it is.

- **Extension methods are `fake/mock only`.** `hostScript`, `ae.call` and
  `ae-a8n extension build` are covered by tests against the in-repo fake host.
  No `ae.call` was made on a real After Effects on either platform.
- **The Windows destination proof is `unproven`** (T090, #72). The isolated
  backend records `destinationProof: "unproven"` and
  `ownershipProof: "unproven"` in `manifest.json`, because it cannot yet show
  that a scripted quit reached the instance this run started. It never reports
  those as proven.
- **Non-interference and recovery were not exercised on Windows.** No run was
  measured while the console user was working, and no crash, kill or hung
  dialog was induced (rows 13 and 15 of the T092 matrix).
- **`ae-a8n setup` is not implemented in this version** and refuses with exit
  7. The macOS helpers it will drive exist; the CLI wiring is #56.
- **The isolated Windows backend does not start After Effects itself** in the
  sense of ownership: it sends a job to an agent that starts AE. The API-level
  `AfterEffects.launch()` ownership guarantees stay macOS-only.
- `latest` is not published from this version. The cross-platform release gate
  (T093, #75) is a prerequisite for that, not for this prerelease.

### Fixed

- A job whose result was already in the channel was reported as a timeout: the
  controller polled `results/<jobId>/result.json` while that directory did not
  yet exist, and a macOS SMB client caches "no such directory" and keeps
  answering it for about a minute after the directory appears. On the real host
  the controller gave up 57 s after the agent had published its refusal. The
  controller now creates the job's result directory before it publishes the
  job, so no poll walks through a directory the agent has not created yet.
- The polling loop now records what it saw (polls, absent, failed, slowest
  read) and says so in the timeout, treats a read that throws or never answers
  as a failed observation instead of crashing or outliving the deadline, and
  makes one last look after the deadline. A result found there is recorded as
  `lateResult` — the run stays `unknown` and quarantined, and the job is never
  re-sent.
- A result that the **first** read found after the deadline was promoted to
  the run's outcome. Publishing a job over a share can outlast a short
  timeout, so that state is reachable; the result cannot have been produced in
  time. It is now recorded as `lateResult` like any other late result — the
  run stays `unknown` and quarantined, and the job is not re-sent. Regression
  test: "does not promote a result the first read finds after the deadline".
- `ae-a8n test --host <name>` refused every run with "the Windows channel key
  is not configured" even when the channel was reachable and the agent was
  heartbeating: the adapter verified the host's key file and then signed the
  job with a key only an injected caller could supply. A remote run now signs
  with the key the host configuration names — the one the agent holds.
- A remote run with no `--user` recorded an empty writer, which the agent
  refused (`A8N-JOB-001: writer.host and writer.user are required`); that
  refusal reached the caller as a timeout, because nothing else was wrong.
  The host configuration's account is now used when the caller names none.
- `ae-a8n agent` accepts the command its own help and the Windows setup plan
  print: `--agent-id`, `--session-id` and `--version` were documented as
  having defaults but were required, so the documented form failed before it
  polled. They now default to `ae-a8n`, the measured interactive session and
  the package version.
- The same command no longer fails with `unknown option <path>`: the CLI's
  argument check read every token as a flag, so the channel root, the key file
  and the host name were refused before the agent started. Values are now
  skipped; only flag tokens are checked.
- A key or channel under a path containing a space (`C:\Users\First Last\…`)
  was refused: `icacls` echoes the path on its first line, and the parser
  treated every word after the first as part of the principal, producing a
  foreign account. The caller now hands the parser the path it asked about
  and the echo is stripped exactly. The refusal direction is unchanged: a
  grant to any account outside owner, SYSTEM and Administrators is still
  refused. Regression tests: "reads a path that contains spaces when the
  caller names it", "still refuses a foreign grant when the path has spaces".
- `scripts/check/packed-package.js` and `scripts/check/public-api.js` started
  `npm` as a bare command, which fails on Windows with `spawn npm ENOENT`;
  they now start it as `node <npm-cli.js>` on every platform (no shell).
- `scripts/release/check.js` looked for `A8N_VERSION` only in `src/index.ts`
  and failed on a tree that declares it in `src/version.ts`. It now reads
  either declaration and still fails when the two disagree with
  `package.json`.
- The ExtendScript host script no longer relies on a nested conditional
  (`a ? x : b ? y : undefined`), which AE 26.5x89's ExtendScript 4.5.6
  mis-evaluated and which made every request fail with `unknown method`.
  Found on the Windows host; `test/host-script.test.ts` pins the statement
  form.

#### Found by the pre-release review of the release diff

The review (`docs/evidence/review-2026-11-11/`) found 7 high and 65 medium
findings. These are the high ones and the mediums fixed here; the rest are
tracked in #93 and #94.

- A CLI option that forgot its value swallowed the next option:
  `setup --channel --dry-run` set the channel to `--dry-run` and left the dry
  run off. A value that starts with `--` is now a usage error; an explicit
  `--flag=value` still allows one.
- A recovery that quarantined the host (an unclassified blocking window) was
  rethrown as a plain timeout, inviting exactly the retry the quarantine
  exists to prevent. It now reaches the caller as `HostQuarantinedError` with
  `A8N-SEC-001`.
- The Windows key-file ACL accepted a domain account that merely shared the
  owner's name (`CONTOSO\alice` for the local `alice`, two different
  principals). Only the machine's or the domain's own qualifier is accepted.
- `ae-a8n recover` on a `--host` target ran `tasklist` on the controller and
  reported the controller's process state as the host's. Recovery now reads
  the host's state through the channel, or refuses with `A8N-JOB-007`.
- The test runner read the quarantine record before taking the target lock, so
  a run that quarantined in between could still be entered. The lock is taken
  first and the record is read under it.
- An agent executor that throws now publishes `unknown` — the command may have
  run — instead of `failed`, which invited a retry.
- `resolveComms` refuses `--key-file` without `--channel` even when the hosts
  file could supply a channel; the guard meant to do this was unreachable.
- A key-load refusal reports its own diagnostic code (`A8N-PERM-005` for an
  ACL failure) instead of always `A8N-JOB-003`.
- A call abandoned before it reached After Effects is reported as not sent
  through the public error layer; it used to become a generic failure.
- The Windows steps in `ci.yml` and `publish.yml` ran under pwsh, which does
  not stop at a failing native command, so a broken first `node --check`
  passed behind a green second one. They run under `bash -e`. The full
  Windows suite is now a required check on `main`, as its comment claimed.
- `scripts/check/packed-package.js` accepts a CRLF shebang line, so a Windows build
  no longer fails the release gate on the line ending alone.
- `recover` validates the run id in a quarantine record before using it as a
  path, and a quarantine record that cannot be written no longer aborts the
  run report — the notice says the next run is not guarded.
- The isolated-session helper refuses a non-numeric or non-positive
  `--timeout` instead of turning its deadline into `NaN`.

### Added

- `ae-a8n agent --hidden`: starts the resident agent as a detached process
  created with `windowsHide` (CREATE_NO_WINDOW), so a logon entry or a
  shortcut does not leave a console window on the desktop for the life of the
  agent. Its stdout, stderr and exit state go to one append-only log
  (`%LOCALAPPDATA%\ae-a8n\logs\agent.log`, or `--log <file>`). The plain form
  keeps its console for interactive debugging.
- Extension methods (#61, `specs/isolated-ae/contracts/extensions.md`):
  `ae-a8n extension build --extension <module> --out <file>` writes a host
  script that declares a consumer's own methods; `AfterEffects.launch({
  hostScript })` runs it, and `ae.call(name, params, { timeoutMs? })` calls
  one. Every method is parsed as ES3 at build time and refused if it is not;
  a name that would replace a built-in host method is refused; an unknown
  name is refused before a request is written, with the declared names in
  the error. `acorn` is now a runtime dependency: the ES3 check is what keeps
  the feature from being an eval.
- macOS session scoping (#49): `src/driver/runtime/mac-session.ts` reads a user's
  login session (`asid`, Aqua/Background) and the apps that live in it, and
  runs a command *inside* another user's session. `ScriptInvocationTransport`
  filters the After Effects processes by uid, sends `DoScriptFile` from the
  target session, and refuses to send anything when the destination cannot be
  established.
- A GUI fallback for a host that stopped answering (#49): `MacGuiRecovery`
  finds a modal window through Accessibility in the target session, presses
  only `OK`/`Cancel`/`Close`/`Dismiss`, never a sign-in or licence window,
  and takes the screenshot of the *target* session. `MacHostRecovery` is the
  policy layer. `AfterEffects.launch({ session: { uid, recover: true } })`
  wires it in.
- `ae.showModalDialog(message)` (#49) raises a native modal dialog through
  the host, so the fallback has something to close.
- The GUI fallback refuses the console session (#49): a recovery never moves
  the cursor or takes the focus of the screen the user is looking at.
- A timed-out operation is **not** sent again after a recovery (#49): the
  driver waits for the result of the request it already sent.
- Menu commands (#45): `ae.menuCommand(nameOrId)` → `MenuCommand.execute()`,
  `ae.undo()`, `ae.redo()`. A run reports the active composition's layers
  before and after, with `added` / `removed` by layer id, and records the
  change in the trace (`menu.execute.scene`). Commands an AEGP plugin
  registers run synchronously through `app.executeCommand`. Only a numeric
  id is sent; no script text. Owned sessions only (`HostNotOwnedError`).
- `LaunchOptions.hostEnvironment`: process-scoped variables set inside AE
  (`$.setenv`) for native plugins to read with `getenv` (#45). Owned
  sessions only.
- Building a scene for a test: `project.createComp()`, `comp.addTextLayer()`,
  `comp.openInViewer()`, `comp.selectLayers()`, `layer.setEnabled()`,
  `layer.transform()`, `layer.shapePaths()` (#45).
- The fake host models text and shape layers, layer ids and selection, the
  active item, registered menu commands with undo/redo, and `$.getenv` /
  `$.setenv`.

### Changed

- `verifiesDestination` is true on macOS as well as Windows (#49): the
  session marker proves that the instance which answered the probe is the
  one this session started.
- `LayerInfo` carries `id`, `enabled`, `selected` and `type`, from
  `comp.layers()` too (part of #23); `enabled` is no longer optional.
- `@ido-bata/ae-a8n/testing` (unstable): `FakeLayer` takes `(name, position)`
  and numbers itself from its comp; `FakeProject.items` is an item collection
  with `addComp`, not an array.

## 0.1.0-alpha.1

Changes since 0.1.0-alpha.0. Verified on macOS against After Effects 2026
(26.5x89); Windows not run. Published through npm Staged Publishing
(`next` dist-tag) and approved by a person with 2FA.
Each item below was reproduced on that host before the change and
re-run after it (`docs/verification.md`).

### Breaking

- `PropertyInfo` is a union on `kind` (`"value" | "no-value" |
  "custom-value" | "group"`) and, for `"value"`, on `valueType`; `value` is
  present only when `kind` is `"value"` (#18, #21). Code that read
  `info.value` as a number has to narrow first:
  `if (info.kind === "value" && info.valueType === "OneD") info.value`.
- `Parameter.get()` and `set()` return `ParameterValue` (`number | readonly
  number[]`) instead of `number`, because colours, points and 3D points
  are arrays (#21). They always were at runtime; alpha.0 typed them as
  `number`. Numeric parameters still read and write plain numbers.
- `Parameter.get()` on a property group rejects with
  `PropertyHasNoValueError`; in alpha.0 it resolved `undefined` (#18).
- `Parameter.set()` / `info(value)` validate the shape on the host before
  writing and reject a mismatch with `ParameterValueError` instead of AE's
  own error (or, for `[]` on a single-number property, instead of AE
  silently storing 0) (#21).

- `openProject` rejects a relative path with a `TypeError` before sending
  anything (#34); it used to reach After Effects, which resolved it against
  its own working directory and failed with `AfterEffectsError` "project
  file not found" even with the file in the caller's directory. Paths are
  not resolved for you.

### Added

- `effect.parameters()` lists every property, including ones without a
  value (`ADBE Tint-0004`, Levels' histogram, Curves, Compositing Options);
  in alpha.0 one such property failed the whole call (#18).
- `PropertyKind`, `PropertyHasNoValueError` (#18).
- `ValueType`, `ValueProperty`, `ParameterValue`, `ParameterValueError`;
  `PropertyInfo.valueType` (After Effects' `PropertyValueType` name);
  `set()` accepts arrays for points, 3D points and colours (#21).
- `AfterEffects.project()` returns the project open now without opening
  anything, e.g. after a timed-out `openProject` (#22).
- Per-call `timeoutMs` on `openProject`, `renderFrame` and `project`;
  `OperationOptions`, `OpenProjectOptions` (#22).
- Bridge: a failure payload may carry `kind` (additive).


### Docs

- Skill and README corrected from the Mac agent lab (#27).
- Example commands use absolute project paths (#34).

## 0.1.0-alpha.0

First published version (`next` dist-tag). Verified on macOS against After
Effects 2026 (26.5x89); Windows not run.

Compared with the pre-release branches this was built from (ido-bata/ae-a8n
#7, #8), real-host verification changed:

### Breaking

- `AfterEffects.close()` returns `CloseResult` (`{ quit, ownership, reason? }`)
  instead of `void`, quits After Effects only when the session owns it, and
  rejects with `UnsavedChangesError` rather than discard unsaved changes
  unless called with `{ unsavedChanges: "discard" }`.
- `AfterEffects.openProject()` rejects with `UnsavedChangesError` over unsaved
  changes unless called with `{ unsavedChanges: "discard" }`.
- `AeDriver.stop()` returns `StopResult` and follows the same rules.
- `./testing` no longer exports `FakeRenderQueue`, `FakeRenderQueueItem`,
  `FakeOutputModule`, `FakeFileFormat` (they modelled an API After Effects
  does not have). `FakePendingFrame` is new.

### Added

- `AfterEffects.ownership()`, `HostOwnership`, `UnsavedChangesError`,
  `CloseResult`, `StopOptions`, `StopResult`, `InvokeOptions`.
- `HostTransport.invoke(entry, options?)` takes an `AbortSignal`; optional
  `confirmLaunched()` and `ownership()`.

### Fixed (each found on a real host)

macOS install discovery and launcher; atomic result publication; build
number; the host's JSON codec on a cold start; `Object.prototype` members in
ExtendScript; composition lookup; one-frame rendering via `saveFrameToPng`;
`close()` waiting for the process to exit; call deadlines covering the
invocation; never abandoning an AppleEvent mid-script; script errors no
longer leave a modal dialog in After Effects.

ExtendScript's nested conditional (#61): measured on AE 26.5x89, the host's
extension-aware `dispatch` evaluated `a ? x : b ? y : undefined` with the
second test deciding the whole expression, so a built-in name found in
`methods` came back as `extensions[name]` and *every* request failed with
`unknown method`. The lookup is statements now, and a check on the shipped
host text refuses a conditional inside a conditional, because Node evaluates
the ungrouped form correctly and the fake host cannot see the difference.

### Fixed (found by the Windows CI job)

The packed-package and public-API checks started npm by name
(`execFileSync("npm", …)`). On Windows `npm` is `npm.cmd`, which Node will
not start without a shell, so the Windows job died on `spawn npm ENOENT`
before checking anything. Both now resolve the npm CLI and run it as
`node <npm-cli.js>` (scripts/npm-cli.js), the same way staging does: no
shell, no bare `npm`, no argument re-parsing. A test refuses a script that
goes back to either form.

### Fixed (found by the release gate)

The gate reads `A8N_VERSION` from the source text. This branch declares it in
`src/index.ts`; the integration line this PR merges into declares it in
`src/version.ts` and re-exports it, so the gate found nothing and failed with
`A8N_VERSION is undefined` on the pull request's merge ref. It now looks in
both files and skips one the tree does not have.
