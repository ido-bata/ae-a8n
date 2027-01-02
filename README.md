# @ido-bata/ae-a8n

Drive a real Adobe After Effects from Node: open a project, apply an effect,
set its parameters, render a frame to PNG — and get typed errors, a trace, and
the files back.

> **0.9.0 — macOS and Windows release.** On both platforms the
> qualified path is the **in-AE receiver**: build the bundled
> `A8NReceiver` plug-in (`receiver/build.sh` on macOS,
> `receiver/build-windows.ps1` on Windows — see "In-AE receiver"
> below), install it with `receiver/install.sh` /
> `receiver/install-windows.ps1`, then launch through
> `InAeReceiverTransport` — attached to a running AE, or
> `ownedInstance: true` for a dedicated one-shot instance. The built-in
> `launch`/`attach`/`resume`/`rebuild`/`terminate` and dispatcher paths
> still refuse before contacting AE on both platforms — on macOS per
> [ADR-0012](docs/adr/ADR-0012.md), on Windows because no qualified
> owned-generation delivery or independent closure exists for them.
> `RouteAdmissionError` reports `not-sent`, `not-required` and `blocked`
> for that attempt. It does not clear an earlier job: if delivery or
> cleanup is unknown, do not resend, switch transports or quit a
> running AE. Keep the job isolated until independent reconciliation.
> The qualified receiver matrix is darwin/arm64 and win32/x64 —
> Windows ARM64, macOS x86_64 and other AE versions are unverified;
> see "What is not proven".

```ts
import { AfterEffects } from "@ido-bata/ae-a8n";

const ae = await AfterEffects.launch();
const project = await ae.openProject("/tmp/work/copy.aep");
const layer = await (await project.comp("Main")).layer("Solid 1");
const blur = (await layer.effects.apply("ADBE Gaussian Blur 2")).parameter("ADBE Gaussian Blur 2-0001");
await blur.set(60);
const frame = await (await project.comp("Main")).renderFrame(0); // { path, width, height, frame }
await ae.close({ unsavedChanges: "discard" }); // the edits above are ours to throw away
```

> **Early release (`0.x`), scoped guarantee.** `0.9.0` is a
> dual-platform release under an owner-approved limited guarantee: the
> in-AE receiver route has real-host evidence on macOS AE 26.5.3x9
> (arm64) and Windows AE 2026 26.5.4x3 (x64) — one-shot job and
> reclaim, deadline UNKNOWN, response-loss exactly-once, quarantine
> auto-stop and next-job success; the opt-in GUI surface is
> experimental with per-capability verification levels; the qualified
> matrix is darwin/arm64 and win32/x64 only — Windows ARM64, macOS
> x86_64 and other AE versions are unverified, listed under "What is
> not proven" below. The API may change before 1.0.0.

## First run with the published 0.9.0 package

The qualified path on macOS and Windows is the in-AE receiver. It
needs the `A8NReceiver` plug-in inside After Effects once; after that
every session is a normal API call.

On macOS:

1. `npm install @ido-bata/ae-a8n`
2. Build the plug-in from the package's `receiver/` sources against
   your local AE SDK:

   ```bash
   AE_SDK_ROOT=/path/to/AeSDK node_modules/@ido-bata/ae-a8n/receiver/build.sh /tmp/a8n-receiver-build
   ```

   This produces `A8NReceiver.plugin` plus `A8NReceiver.artifact.json`
   (the attestation manifest binding the binary's SHA-256).
3. Install it into the approved shared MediaCore location. Quit After
   Effects first — the installer refuses while any AE process runs:

   ```bash
   node_modules/@ido-bata/ae-a8n/receiver/install.sh install /tmp/a8n-receiver-build
   node_modules/@ido-bata/ae-a8n/receiver/install.sh verify
   ```

   `install.sh` refuses to overwrite a bundle it cannot prove is ours,
   preserves a replaced ours-bundle as `A8NReceiver.retained-<sha12>`,
   and `uninstall` removes only provably-ours files. `--target-root`
   exists for staging/tests; the default is
   `~/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/`.
4. Launch through the receiver transport. Attached mode binds to your
   already-running AE and never owns or quits it:

   ```ts
   import { AfterEffects, InAeReceiverTransport } from "@ido-bata/ae-a8n";

   const ae = await AfterEffects.launch({
     transport: new InAeReceiverTransport(),
     hostScript: "path/to/your-extension.jsx", // optional static extension
   });
   // … ae.call / project / comp operations as usual …
   await ae.close(); // detaches the channel; your AE keeps running
   ```

   For a dedicated one-shot instance that the session spawns, attests,
   and reclaims itself, pass `ownedInstance: true` — it never touches
   your own AE processes:

   ```ts
   const transport = new InAeReceiverTransport({ ownedInstance: true });
   const ae = await AfterEffects.launch({ transport, hostScript });
   ```

   The plug-in activates only for the channel's proven target process
   (pid + start time); every other AE instance — including yours —
   stays inert. If the plug-in is absent or fails attestation,
   `launch` refuses with `HostUnavailableError` before any job is sent.
5. `npx @ido-bata/ae-a8n doctor` — read-only; it names every blocker
   with a remedy and exits `3` while any remain. On macOS the usual
   ones are After Effects' **Settings → Scripting & Expressions →
   Allow Scripts to Write Files and Access Network**, and — on AE
   26.5+ — approving the driver's script folder when AE shows its
   modal.

On Windows (PowerShell, Windows 11 x64):

1. `npm install @ido-bata/ae-a8n`
2. Build the plug-in from the package's `receiver/` sources against
   your local AE SDK; the script locates the MSVC C++ toolset through
   Visual Studio 2022's vswhere:

   ```powershell
   $env:AE_SDK_ROOT = 'C:\path\to\AeSDK'
   .\node_modules\@ido-bata\ae-a8n\receiver\build-windows.ps1
   ```

   This produces `receiver\build\A8NReceiver.aex` plus
   `A8NReceiver.artifact.json` — the same attestation contract as the
   macOS build. `-Arch arm64` exists but is unverified.
3. Install it into the plug-in folder AE's own registry entry declares
   for the version. Quit After Effects first — the installer refuses
   while any AE process runs:

   ```powershell
   .\node_modules\@ido-bata\ae-a8n\receiver\install-windows.ps1 install .\node_modules\@ido-bata\ae-a8n\receiver\build -AeVersion 26.0
   .\node_modules\@ido-bata\ae-a8n\receiver\install-windows.ps1 verify
   ```

   `install-windows.ps1` manages the deployed trio (`.aex` +
   `.artifact.json` + `.ae-a8n.json` marker) as a unit under each AE
   version's `PluginInstallPath`, refuses to touch bytes it cannot
   prove are ours, preserves a replaced ours-trio as
   `A8NReceiver.retained-<utc>-<sha12>-<rand>`, and `restore`
   promotes the newest provably-consistent retained generation back.
   `-TargetDir` exists for staging/tests only; mutating commands on
   the official placement require `-AeVersion`.
4. Launch through the receiver transport — the same code as on
   macOS. Attached mode binds to your already-running AE; on Windows
   `ownedInstance: true` spawns a dedicated instance inside a
   kill-on-close Job Object that the session provably owns and
   reclaims.
5. `npx @ido-bata/ae-a8n doctor` — same read-only checks; a host
   target (`--host`) selects the Windows adapter.

What you are consenting to: on the receiver route the package never
starts or quits your After Effects unless you opt into
`ownedInstance: true` (which spawns and reclaims a dedicated instance
it provably owns). The built-in launch paths remain admission-blocked
on both platforms for this release. The package never retries a timed-out
call; a wedged job quarantines the transport until recovery is proven,
and on the owned route the instance is stopped automatically after a
bounded grace. The guided multi-user flow (`doctor --user`, `test`,
`recover`) is in
[docs/quickstart.md](https://github.com/ido-bata/ae-a8n/blob/main/docs/quickstart.md);
`ae-a8n setup` is not implemented yet.

## Status

| Route | Current availability |
| --- | --- |
| In-AE receiver, macOS arm64 | **Qualified.** Verified on real host against AE 26.5.3x9: attached and `ownedInstance` launch, deadline UNKNOWN, response-loss exactly-once, quarantine auto-stop, reclaim and next-job success ([#675](https://github.com/ido-bata/ae-a8n/issues/675)). Requires the operator-built `A8NReceiver` plug-in — see "First run". |
| In-AE receiver, Windows x64 | **Qualified.** Verified on real host against AE 2026 (26.5.4x3) on Windows x64: attached and `ownedInstance` launch through a Job-Object-contained instance, deadline-bounded return, identity-bound reclaim, next-job success, killed-job exactly-once and non-interference with pre-existing AE processes ([#721](https://github.com/ido-bata/ae-a8n/issues/721)). Requires the operator-built `A8NReceiver.aex` — see "First run". Windows ARM64 is refused as unqualified. |
| Built-in native / dispatcher paths, macOS and Windows | Refused before launch by admission ([ADR-0012](docs/adr/ADR-0012.md) on macOS; no qualified owned-generation delivery or independent closure on Windows); not a qualified 0.9.0 route on either platform. |
| Fake host | Explicit test transport only. It does not start AE or prove native behavior. |

### Historical evidence, not 0.9.0 qualification

| | |
| --- | --- |
| macOS | Verified against After Effects 2026 (26.5x89, Japanese UI) on macOS 27, arm64: launch, project/comp/layer lookup, effects by match name, parameter write/read, one-frame PNG render, typed failures, timeouts, session ownership; 20 consecutive fresh-session runs. Packaged 0.3.0 additionally passed the local E2E (launch → comp → text layer → render → owned quit) on AE 2027 (27.0x78), four consecutive runs on 2026-11-18 |
| Windows | Verified against After Effects 2026 (26.5x89, English UI) on Windows 11 x64: cold launch, install discovery, process ownership and quit-only-what-this-session-started, menu commands, `hostEnvironment`, scene building, Undo/Redo, and Ae_Restro's 33-check E2E through this API (3 runs). The isolated backend also ran end to end on that host on 2026-11-11: a signed job over the channel, an in-session agent, AE started, comp and text layer built, frame 0 rendered, and the started process quit — twice. Packaged 0.3.0 passed the local E2E on AE 2027 (27.0) twice on 2026-11-18 (owned launch, render, owned quit; see [docs/evidence/windows-2026-11-18](https://github.com/ido-bata/ae-a8n/blob/main/docs/evidence/windows-2026-11-18/)). See [docs/windows-verification.md](https://github.com/ido-bata/ae-a8n/blob/main/docs/windows-verification.md) and [docs/verification.md](https://github.com/ido-bata/ae-a8n/blob/main/docs/verification.md). ARM64 and non-English UIs not run |
| In-AE receiver plug-in | macOS arm64 `A8NReceiver.plugin` built from `receiver/` sources against the AE SDK; installed via `receiver/install.sh` into the approved MediaCore path; real-host acceptance on AE 26.5.3x9 recorded under [#675](https://github.com/ido-bata/ae-a8n/issues/675) and `docs/evidence/`. Windows x64 `A8NReceiver.aex` built via `receiver/build-windows.ps1` (MSVC + AE SDK) and installed via `receiver/install-windows.ps1`; real-host acceptance on AE 2026 26.5.4x3 recorded under [#721](https://github.com/ido-bata/ae-a8n/issues/721). x86_64 macOS and Windows ARM64 unbuilt |
| In-AE dispatcher (opt-in, legacy) | macOS AE 26.5.3 (`26.5.3x9`): the packed-consumer real lane passed on 2026-11-17 — handshake, comp/layer edit, PNG render, static extension call, authorization and instance-pin refusals, pinned reconnect, attached safe close — and `Scripts/Startup` auto-activation was observed. Superseded by the receiver route for new work; admission-blocked on both platforms in this release. No Windows real-host run exists |
| Node | 22 or later (developed on 24) |

What has been checked, and how, is in [docs/verification.md](https://github.com/ido-bata/ae-a8n/blob/main/docs/verification.md).

For `0.9.0`, real-host evidence is bound to the release candidate on
macOS AE 26.5.3x9 (arm64) and Windows AE 2026 26.5.4x3 (x64) for the
receiver route; platform records under `docs/evidence/platforms/`
name the exact candidate commit and tarball each run was bound to.

What is **not** proven in `0.9.0`, so a green run is not read as more
than it is:

- **The qualified receiver matrix is darwin/arm64 and win32/x64
  only.** Windows ARM64 is refused at launch — it has neither a
  qualified build nor real-host evidence; macOS x86_64 has no
  verified build; every other platform is unqualified.
- **AE version coverage is narrow.** The receiver route is verified
  on AE 26.5.3x9 (macOS arm64) and AE 2026 26.5.4x3 (Windows x64);
  other AE versions are unverified until a run binds evidence to
  them.
- **The built-in launch paths are admission-blocked on both
  platforms** for this release ([ADR-0012](docs/adr/ADR-0012.md) on
  macOS; no qualified owned-generation delivery or independent
  closure on Windows); the qualified route is the in-AE receiver
  only.
- **The Windows owned route's containment covers the `AfterFX.exe`
  census.** The Job Object proves ownership and enables reclaim of
  the instance it spawned, but cannot prove the absence of helpers a
  non-cooperating application might start. The shared MediaCore
  directory under `Program Files` is deliberately out of scope — it
  needs elevation and separate owner approval.
- **The opt-in GUI surface is experimental.** Most GUI ops are
  `automated test` verified against the in-repo fake host; only the rows
  marked `verified on real host` in the guarantee-boundary matrix are
  proven. Do not build unattended automation on unverified ops.
- Extension methods via `hostScript` / `ae.call` are verified on real
  host through the **in-AE receiver** path on macOS AE 26.5.3x9 and
  Windows AE 2026 26.5.4x3 (and historically through the dispatcher
  path on the same macOS host); they remain `fake/mock only` on the
  default script-invocation transport.
- On the Windows isolated backend `manifest.json` records
  `destinationProof: "unproven"` and `ownershipProof: "unproven"`; the backend
  never reports them as proven.
- Non-interference with a working console user, and recovery from a crash or a
  hung dialog, were not measured on Windows.
- `ae-a8n setup` is not implemented in this version; it refuses and changes
  nothing.
- The native-channel mutation path (`prepareNativeChannel`,
  `publishNativeRequest`, consent grants, `reconcileItemComment`) is
  `fake/mock only`: verified against the ae-devtools fake C++ intake and
  shared wire-case fixtures, never against real After Effects. Real-host
  verification is tracked in ae-devtools #223. Authorization grants are
  an ae-a8n policy layer — they decide what this client will sign, not
  what a same-OS-user process could forge; see ADR-0004.

## Install

```bash
npm install @ido-bata/ae-a8n
```

Requirements on the machine that runs After Effects:

- After Effects installed in the default location (`/Applications/Adobe After Effects <version>/` on macOS, the per-user `app\Adobe After Effects <version>` layout or a registry-declared install on Windows), or pass `installDir`.
- **Settings → Scripting & Expressions → Allow Scripts to Write Files and Access Network** enabled. Without it the host can open a result file but never write it; `doctor` reports it as `A8N-PERM-003`, and `launch` refuses up front when the preference is provably off.
- On **After Effects 2026 (26.5)** the host also needs AE's approval to run scripts from the driver's folder: AE refuses the first `DoScriptFile` with `-1708` and shows a modal that points at its Scripting & Expressions panel. Approve the session's `staging/` folder there (the folder holds the entry script and the staged host script). The approval's granularity — per folder, per script, or coarser — is still unmeasured; a read-only probe and protocol for measuring it on a real Mac are in [docs/script-trust-measurement.md](docs/script-trust-measurement.md).

The full first-run sequence — install, `doctor`, the human permission
approvals, first launch, version check, close, and reconnect after a restart —
is in [docs/quickstart.md](https://github.com/ido-bata/ae-a8n/blob/main/docs/quickstart.md).

## Doctor

`ae-a8n doctor` is the read-only entry point. A bare `doctor` probes the
**local** script-invocation path — the session you are running it in — so a
running After Effects is reported as info (`A8N-AE-009`), not refused, and
the console-session separation checks do not apply. `doctor --user` /
`--host` / `--target` probe the isolated-session path instead. It reports
every fact it could not read as `unproven` (a warning or info check), never
as a pass, and every blocker with a human-readable remedy. It does not
start After Effects, open a session, change TCC or SIP, read a credential,
or send an Apple Event.

```bash
npx @ido-bata/ae-a8n doctor
npx @ido-bata/ae-a8n doctor --json
npx @ido-bata/ae-a8n doctor --user ae-test
npx @ido-bata/ae-a8n doctor --host WIN-AE-01
```

Exit `0` means no blocker was found; exit `3` means at least one was. `--json`
prints exactly one document on stdout, with `schemaVersion`, `checks[]` and
`nextActions[]`; a warning does not by itself fail the command. A host target
selects the Windows adapter even when you invoke the CLI on another platform.
If the Windows probe commands cannot run there, the facts that depend on the
host are reported as unreadable and the command exits blocked.

## Test

`ae-a8n test -- <command>` runs the command inside the target session, once,
and keeps what it saw under `~/.ae-a8n/runs/<runId>/`: `manifest.json`,
`report.json`, `trace.jsonl` and `artifacts/`. It refuses before it opens
anything when `doctor` would report a blocker, when another run holds the
target's lock, or when a prior run left a quarantine record.

```bash
npx @ido-bata/ae-a8n test -- ./node_modules/.bin/vitest run
npx @ido-bata/ae-a8n test --json --timeout 600000 -- ./run-e2e.sh
```

Exit `0` pass, `5` test failed, `4` refused for safety, `3` environment
blocked, `6` unknown and quarantined. A timeout is `unknown`, never a failed
test, and a run that timed out is never re-sent automatically. With `--json`
stdout is exactly one document and the human summary goes to stderr.

## Recover

When a run times out, `test` quarantines the target and refuses to run again
until the state is looked at. `ae-a8n recover` shows what the run left behind
and releases only what cannot be wrong:

```bash
npx @ido-bata/ae-a8n recover                 # inspect; changes nothing it must not
npx @ido-bata/ae-a8n recover --dry-run       # say what it would do
npx @ido-bata/ae-a8n recover --force         # also clear the quarantine record
```

A lock whose recorded process is gone is released. A quarantine record is
only reported: it exists because nobody could prove the run had ended, so
clearing it takes an explicit `--force` from someone who checked. `recover`
never quits After Effects, never re-sends a command and never deletes a run
directory.

## Report

`ae-a8n report` reads a stored run and prints or re-renders its report. It
never starts After Effects and never changes the run.

```bash
npx @ido-bata/ae-a8n report                     # the most recent run
npx @ido-bata/ae-a8n report --run <id> --format json
npx @ido-bata/ae-a8n report --format junit      # for CI
```

`--format json` prints the stored `report.json` byte for byte; `--format junit`
maps each verdict to a testcase, and a `blocked` or `unknown` verdict becomes an
`<error>`, never a pass. A run that never wrote a report exits 1 and names
`recover`: `report` never returns an empty success.

## Supervision

`ae-a8n supervise status --session-root <dir>` reads the durable
supervision report a session publishes (`supervision.json`) — the same
document `ae.supervisionState()` returns — and is strictly read-only: it
never starts a monitor, presses a control or mutates the session.
`ae-a8n supervise watch --session-root <dir>` polls and prints each
phase/health transition until interrupted. Missing, corrupt or stale
state is reported as `unavailable`/`monitor-lost`, never as healthy.

`setup` is not implemented yet in this increment: it parses its contract flags
and then fails closed with a notice. It does not report success for work it did
not do.

## What it does to your After Effects

This is a tool that operates someone's desktop application. The rules it
follows ([docs/sessions.md](https://github.com/ido-bata/ae-a8n/blob/main/docs/sessions.md)):

- **Ownership.** `ae.ownership()` is `owned` only if this session started After
  Effects and it is still that process; `attached` if AE was already running;
  `unknown` if neither can be established (for example when the Windows process list cannot be read). `close()`
  quits AE **only when owned**, and otherwise returns `{ quit: false, reason }`.
- **Unsaved changes are never discarded by default.** `close()` and
  `openProject()` reject with `UnsavedChangesError` instead. Pass
  `{ unsavedChanges: "discard" }` when the changes are your own.
- **Timeouts end the wait, not the work.** ExtendScript cannot be interrupted;
  a timed-out call's script keeps running and the next call waits for it.
  Nothing is retried automatically.
- **It never kills After Effects.**

Open a copy of a project, not the original: nothing here saves, but an
unsaved edit in someone's open project is still their work.

## API

| | |
| --- | --- |
| `AfterEffects.launch(options?)` | `{ sessionRoot?, installDir?, timeoutMs?, readinessTimeoutMs?, transport?, hostEnvironment? }`; `hostEnvironment` is set inside an owned AE process (`$.setenv`) for native plugins; `timeoutMs` is the per-call default, which `openProject`, `project` and `renderFrame` can override for one call; `readinessTimeoutMs` extends the readiness-probe budget (default 180 s) for slow cold starts; waits for a readiness probe |
| `AfterEffects.attach(options?)` | same options plus `target?: { pid? }`; connects to an already-running AE **only** — the attach-only transport has no path to process creation. No candidate / several candidates / another session's AE / unreadable process list / an unanswered probe all reject with `AttachTargetError` (`reason`: `not-found`, `ambiguous`, `wrong-session`, `unknown-target`, `unresponsive`, `unsupported`); nothing is resent or retried. On Windows the script lane cannot attach (every delivery is an `AfterFX.exe -r` spawn) — use `transport: "in-ae-dispatcher"` or a supplied transport |
| `ae.info()`, `ae.version()` | version from the probe / live |
| `ae.ownership()` | `{ kind: "owned" \| "attached" \| "unknown", evidence }` |
| `ae.openProject(path, { unsavedChanges?, timeoutMs? })` | → `Project`; `path` must be absolute (`/…`, `C:\…`, `\\server\…`), otherwise `TypeError` before anything is sent |
| `ae.project({ timeoutMs? })` | → `Project` for the project open now, without opening anything (e.g. after `openProject` timed out) |
| `ae.comps()`, `project.comps()`, `project.info()` | listings |
| `project.comp(name)` → `Comp` | `comp.info()`, `comp.layers()`, `comp.layer(name)` |
| `comp.renderFrame(frame, { subdirectory?, prefix?, timeoutMs? })` | one PNG under `ae.artifactsDir`; size read from the file |
| `layer.effects.all()`, `.apply(id)`, `.get(id)` | `id` is a match name (stable) or display name (localised) |
| `effect.parameters()`, `effect.parameter(id).get()` / `.set(v)` / `.info()` | every property is listed with a `kind` (`value`, `no-value`, `custom-value`, `group`) and its `valueType`; it has a `value` only when `kind` is `"value"`: a number (`OneD`, `LAYER_INDEX`, `MASK_INDEX`), `[x, y]` (`TwoD*`), `[x, y, z]` (`ThreeD*`) or `[r, g, b, a]` (`COLOR`). `set` takes the same shapes |
| `ae.menuCommand(nameOrId)` → `MenuCommand` | by menu text (localised for AE's own commands; a plugin's name for its own) or id; `EntityNotFoundError` (`kind: "menu-command"`) when AE has no such item |
| `command.execute({ timeoutMs? })`, `ae.undo()`, `ae.redo()` | → `{ id, before, after, added, removed, durationMs }`: the active comp's layers around the command, compared by id; also traced as `menu.execute.scene`. **Owned sessions only** (`HostNotOwnedError`) |
| `project.createComp({ name, width, height, duration, frameRate })` → `Comp` | refuses a name an item already has |
| `comp.addTextLayer({ text, font?, fontSize?, fillColor?, position? })` | → `{ layer, info }`; `info.font` is what AE applied |
| `comp.openInViewer()`, `comp.selectLayers(names)` | make the comp active; select exactly these layers |
| `comp.time()` | → `{ comp, time, frame }`: the current-time indicator (`CompItem.time`), read-only |
| `project.state()` | → `{ itemCount, dirty, activeItem }`: the project facts the DOM exposes, read-only |
| `layer.setEnabled(on)`, `layer.transform()`, `layer.shapePaths()` | video switch; transform values; a shape layer's paths in layer space |
| `layer.property(path)` | one property by name/match-name path (e.g. `["ADBE Transform Group", "ADBE Position"]`); the `PropertyInfo` also carries `selected`, `isTimeVarying` and `keyframes` (`{ index, time, value }`) where the host exposes them — read-only |
| `ae.close({ unsavedChanges? })` | → `{ quit, ownership, reason? }` |
| `ae.supervisionState()` | → `SupervisionReport`: the durable GUI-supervision document (`ae-a8n.supervision/v1`) — phase, observation health, blocking evidence, pending requests. Absent/corrupt/stale state reports `unavailable`/`monitor-lost`, never a fabricated healthy state |
| `AfterEffects.rebuild(options)` | verified relaunch after proven owned process loss; refuses attached/unknown ownership, PID reuse, residual instances and live monitor leases; reconciles pending requests without resending |
| `startDetachedSupervisor(options)` | spawns an observation-only supervisor process that keeps the monitor lease/heartbeat after the caller exits; no GUI mutation authority |
| `ae.diagnostics()` | → `SessionDiagnostics`: host crash reports, host logs and the trace collected into `ae.artifactsDir/diagnostics/`; `notes` says what could not be collected |
| `ae.tracePath`, `ae.traceEvents`, `ae.artifactsDir` | evidence |

Errors: `EntityNotFoundError` (with `kind`), `UnsavedChangesError`,
`PropertyHasNoValueError` (a `get`/`set` on a property without a value; nothing
is written), `ParameterValueError` (a `set` whose shape does not fit the
property's `valueType`; nothing is written),
`AfterEffectsError` (AE's own message; `cause` holds the protocol-level
error), `AfterEffectsNotInstalledError`. Lower-level pieces (`AeDriver`,
`ScriptInvocationTransport`, `resolveInstall`) are exported for tooling.

Not in this release: saving, layers other than text, keyframe writes (keyframe
*readback* is available via `layer.property`/`effect.parameter().info()`),
expressions, render-queue output modules.

### GUI automation surface (experimental)

0.7.0 adds a gated GUI surface — `ae.panels()`, `ae.windowOps()`,
`ae.workspace()`, `ae.menuBar()`, `ae.dockedPane()`, `ae.timeline()`,
`ae.effectControls()`, `ae.renderQueue()`, `ae.contextMenu()`,
`ae.fileDialog()`, `ae.projectDialog()`, `ae.compView()`,
`ae.dragDrop()`, `ae.input()`, and `ae.record`/`ae.evidence()` — plus
operation-level contracts (`src/operations/`), UNKNOWN-scope holds
(`ae.acknowledgeUnknown`), expected-modal registration
(`ae.expectModal`) and per-path readiness. Every surface exposes a
`*Capabilities()` report stating support and verification level per
operation; mutations are fail-closed (attribution, ownership,
UNKNOWN-scope and input-authorization gates). Most GUI ops are
`automated test` verified only — the proven subset is the
`verified on real host` rows of
[`docs/evidence/guarantee-boundary-matrix.json`](docs/evidence/guarantee-boundary-matrix.json).
Do not build unattended automation on unverified ops.

### Driving a plugin's menu command

```ts
import { AfterEffects } from "@ido-bata/ae-a8n";

// The plugin reads PLUGIN_OUT with getenv; AE started by LaunchServices
// would not inherit it from this process.
const ae = await AfterEffects.launch({ hostEnvironment: { PLUGIN_OUT: "/tmp/plugin-out" } });
const comp = await (await ae.project()).createComp({ name: "E2E", width: 400, height: 300, duration: 1, frameRate: 30 });
const { info } = await comp.addTextLayer({ text: "H", font: "ArialMT", fontSize: 200 });
await comp.openInViewer();
await comp.selectLayers([info.name]);
const run = await (await ae.menuCommand("My Plugin: Run")).execute();
console.log(run.added); // the layers the plugin created
await ae.undo();
await ae.close({ unsavedChanges: "discard" });
```

A command that opens a modal dialog blocks After Effects until a person
dismisses it, and the call times out; a plugin driven this way needs a mode
that reports instead of alerting.

On macOS, do **not** recover by moving the physical user's cursor or clicking
through the user's desktop. A recovery may only act inside the session the
After Effects instance lives in, and it must never press a sign-in or licence
button. The [macOS isolation notes](https://github.com/ido-bata/ae-a8n/blob/main/docs/offstage-macos.md)
describe the separate-user session this needs (`offstage`'s session lane, or an
equivalent native runner), its safety gates, and what is still unverified. It
is **opt-in** and not verified against real AE yet (see
[#49](https://github.com/ido-bata/ae-a8n/issues/49)).

### `@ido-bata/ae-a8n/testing`

An in-process fake After Effects (`FakeAfterEffectsTransport`) that runs the
real host script against a modelled object model, for testing code built on
this package without After Effects. **Unstable:** its shape follows what real
After Effects turned out to do and changes with it.

## Examples and the agent skill

- [`examples/inspect.ts`](examples/inspect.ts) — install, ownership, listing; changes nothing.
- [`examples/smoke.ts`](examples/smoke.ts) — the minimal real-host smoke: launch → version → handshake → project → close; read-only, skips cleanly without After Effects.
- [`examples/render-compare.ts`](examples/render-compare.ts) — apply, set, render before/after, count changed pixels.
- [`examples/extension-consumer.ts`](examples/extension-consumer.ts) — a consumer-side static extension: `ae-a8n extension build` a host script, launch with it, call the method through `ae.call`; skips cleanly without After Effects.
- [`skills/after-effects-automation/SKILL.md`](skills/after-effects-automation/SKILL.md) — instructions for AI coding agents: how to use this package against a real After Effects without damaging anyone's work, and how to investigate failures. Both directories ship in the package; installing the package does not register the skill with any agent — copy it where your agent loads skills from.

## Development

Contributors and coding agents: bootstrap, daily commands, worktree lifecycle, and verification levels are in [docs/development.md](docs/development.md). Agent-facing operating rules are in [AGENTS.md](AGENTS.md). Consumer acceptance (clean install → real-host smoke, and what ae-test / Aulymo need) is in [docs/consumer-acceptance.md](docs/consumer-acceptance.md).

## Known risks

- A long-running script lets other installed CEP extensions run inside it. One
  such extension raised a modal alert once, which blocks After Effects until a
  person dismisses it.
- One repeat run stalled at quit (cause not established; not seen again in 20
  runs). One cold launch took 171 s of the 180 s readiness budget.

## License

MIT
