# Windows: what has been verified, and how to repeat it

Evidence levels are those of [verification.md](verification.md). Nothing here is
a claim that Windows "works": the table says which gate was reached.

## Environment

| | |
| --- | --- |
| OS | Windows 11 Home Insider Preview 10.0.29683, 13th Gen Intel Core i7-13700H |
| Node / npm | 26.12.0 / 11.20.0 (native Windows processes only; no WSL) |
| After Effects | 26.5x89 (`app.version`), English UI, installed outside `C:\Program Files\Adobe` |
| Scripting | "Allow Scripts to Write Files and Access Network" on (`Pref_SCRIPTING_FILE_NETWORK_SECURITY = 1`) |
| CEP extensions present | several third-party panels (including Ty Plus and a Discord presence panel) |
| npm package | `@ido-bata/ae-a8n@0.1.0-alpha.0` installs |
| Code | `ido-bata/ae-a8n` `main@caabf04`; fixes in PR #17: `963b674`, `a668f86` |
| Date | 2026-10-16 |

## Gates

| Gate | Result | Level | Notes |
| --- | --- | --- | --- |
| P0 environment, safe dedicated session | **pass** | real host | No AE process before the run, no unsaved user project; AE started by the supervisor for the run. |
| P1 independent JSX | **pass for space-free paths; `-r` fails for paths with whitespace** | real host | See "P1". |
| P2 launch, readiness, `app.info`, result file | **pass, including a cold start through ae-a8n** (after a fix) | real host | Attach: probe 0.9 s. **Cold:** no AE running, then `AfterEffects.launch()`, ready in 7.4-8.8 s, then `version()`, `openProject`, `project.info`, `comp`, `comp.info`, `layers`, `close()`; 8/8 sequences, no modal. Before the fix the cold start failed 2/2 (below). `close()` leaves AE running: ownership is `unknown`. |
| P3 real `.aep`, comp/layer, write and read back | **pass on a clean AE** (blocked earlier, cause found: see "The modal") | real host | open → info → comps → comp → layers → layer → effect apply → parameter set/get, every call ~0.3-0.7 s, no modal. The earlier block was a global AE object left by *another* script, not ae-a8n. |
| P4 effect + PNG, pixels changed | **pass** | real host | Two 1920x1080 PNGs; Gaussian Blur 0 → 100 changed 453,574 pixels, identical in every run. |
| P5 ae-test real-host | **partial: the runner works; ae-test refuses the Windows session by design** | real host + fake | See "P5". Unmodified ae-test cannot run against a real AE here because ownership is `unknown`. With a verification-only ownership shim outside both packages: a real blur spec passed, the snapshot compared equal on a second cold start, a typed-error spec passed, a deliberately false assertion failed as intended, and teardown quit AE every time. |
| P6 fresh-session repeats, exceptions, cleanup | **repeats pass (10/10 attach, 8/8 cold); overlap understood; one modal unexplained** | real host | See "P6". |

Gate durations (wall clock): AE cold start to a usable GUI ~75 s (two
splash-like dialogs for ~60 s, then the main window); `-r` against a running AE
~0.4-1.1 s from launcher start to the JSX's file appearing.

## P1: what is established

Success is always "the file the JSX wrote has the expected content", never the
launcher's exit code (it is 0 whether or not the script ran).

| Delivery | Path | Result |
| --- | --- | --- |
| `File > Scripts > Run Script File` (menu item posted to the main window, path typed into the file dialog) | ASCII | ran |
| same | Japanese + space | ran; the JSX read back its own path and wrote `日本語` as UTF-8 |
| `AfterFX.exe -r <path>` to a running AE | ASCII | ran (~0.4 s) |
| same | Japanese, no space | ran |
| same | contains a space | **did not run, no error, no dialog; launcher exits 0** |
| same | contains a space, 8.3 short name of its directory | ran |
| same | contains a space, forward slashes | did not run |
| same | any path wrapped in `"..."` (also what Node adds for a space) | did not run |
| `AfterFX.exe -r` on a cold start | not run as its own case | - |

So the script engine and the path are fine (the GUI runs everything); the
command-line delivery of `-r` drops a path with whitespace, silently. The
original P1 failure was this (a Japanese path *with a space*) plus, in the
following attempts, an Adobe survey dialog; **that the survey dialog by itself
blocks scripts was not established**. What was established is a different
modal doing so: an error dialog ("Can't import file "After"", caused by a
malformed command line in a test) made every later `-r` fail until it was
closed. Scripts sent while a modal is open are dropped, silently.

Handled in #17: with whitespace in the entry path the transport hands `-r` the
8.3 short name of the directory (decoded as UTF-8; PowerShell otherwise answers
in CP932 and a kana short name was garbled), or refuses before launching with
`UnsupportedScriptPathError` naming `sessionRoot`. 8.3 names can be disabled on
a volume; that case is the refusal, **not verified on such a volume**.

## Found only on the real host, fixed in #17

- Discovery stopped at the newest `Adobe After Effects <year>` directory; on
  this machine `C:\Program Files\Adobe\Adobe After Effects 2026` is a 17-file
  leftover with no `AfterFX.exe`, so `new ScriptInvocationTransport()` threw.
  Real run: old code throws; new code returns the 26.5 install via the
  Uninstall registry (`InstallLocation`), no path hard-coded.
- That registry location also holds a stray `Support Files\AfterFX.exe`
  (25.6.4) next to the real install. The first version of the fallback picked
  it. Versioned installs under a location now win.
- `AfterFX.exe -r` with whitespace in the path (above).

## The modal: "Unable to execute script at line 0. Object is invalid"

**Cause (reproduced without ae-a8n): a script left a global variable holding an
After Effects object, and a later script switched projects with `app.open`.**
`AfterFX.exe -r` runs every script in one persistent engine (`$.engineName` is
`main`), so a top-level `var comp = app.project.items.addComp(...)` outlives the
script. When the project that `comp` belongs to is replaced, AE shows the modal
as the switching script ends, and the dialog regenerates after every OK.

Controls, each from a fresh AE process, plain JSX, ae-a8n not involved. Steps:
1. build and save a project (`newProject`, `addComp`, `addSolid`, `save`);
2. `app.open` a different `.aep`; 3. run a script that only writes a file.

| Condition | Result |
| --- | --- |
| A: all AE references inside an IIFE | pass, 2/2 |
| B: top-level `var comp = ...` (an AE `CompItem`) | **modal after step 2, 2/2** |
| C: top-level `var`s holding only `File` objects, the comp inside a function | pass |
| D: as B, but `comp = null` before the script ends | pass |
| E: as B, no `app.open` | pass (the stale reference alone is harmless) |
| F: as B, `app.open` run from `#targetengine "a8n_probe"` | **modal** |

F matters for the fix: a separate target engine does **not** avoid it, because
the stale object lives in `main`. `#targetengine` isolation was therefore not
implemented. ae-a8n itself leaves only `__a8n` (a plain object of path strings)
and wraps the host in an IIFE, so it holds no AE object across calls.

What this means for ae-a8n: it cannot prevent another script's globals from
breaking a project switch, and it cannot clear them. What it can do is name the
condition. A call that times out while an AE dialog is open looks like any other
timeout; "a modal dialog may be open in After Effects" in that message is a
candidate follow-up. **Not done**: that is a diagnostic change, not a fix.

The first occurrence (before this was understood) followed `mkfixture.jsx` and
`savefixture.jsx`, both of which had top-level `var comp`.

### The "second script" dialog (corrected; see ae-a8n#41)

Full text, read from the dialog: *"After Effects warning: Attempt was made to run
a second script while another script was already running. Second script was not
run. Try launching AE with the -ro or -so flag to override this behavior."*

**Correction.** An earlier version of this document said that two overlapping `-r`
scripts reproduce this dialog and that it is then transient. That was wrong: the
dialog seen in that test was AE's own progress window, *"Executing Script long.jsx...
Script execution time 0 minutes 3 seconds. [Cancel]"*, which AE shows for any script
that runs longer than about a second (also for a lone `-r`). Two overlapping `-r`
are simply queued: the second runs when the first ends, with no warning.

What is known:

- The "second script" dialog has only been seen in the persistent cases (four so
  far, text read in full each time), at the first `project.open` after a launch,
  ~1 s after the probe answered. AE was responsive and idle behind it; the call and
  a later `app.quit` timed out; one OK click did not clear it and a fresh `-r` ran
  nothing.
- ae-a8n's own calls do not overlap in practice (the next `-r` is spawned >0.3 s
  after a 0.4-0.6 s script).
- It is rare: 4 in about 150 sessions through ae-a8n, 0 in 47 plain `-r` JSX
  trials with a probe-then-open sequence (0 in 25 more under heavy CPU load).
- Safe Mode cannot be used to rule third-party code out: it does not load the
  Scripting plugin at all ("Unable to execute script. The Scripting plugin is not
  installed.").
- No sleep, resend, retry or serialisation was added; nothing here shows one would
  address it. See #41 for the experiments and their counts.

### A cold start that never answers (found and fixed, #17)

Before the fix `launch()` on a cold start failed 2/2: AE was up, healthy and idle
a minute later, but the one probe `-r` sent at launch had been dropped, and the
probe waited out its 180 s. Re-sending the probe every 5 s (tried, reverted) was
worse: a `-r` sent while AE was starting produced *"Unable to execute script. The
Scripting plugin is not installed."*, which blocked the start, and a second
`AfterFX.exe` instance was left running. The fix sends no script until AE's main
window is visible (`AE_CApplication*` plus `IsWindowVisible`; AE creates it
hidden and shows it after the plug-ins load; the class name does not depend on
the UI language). A probe sent the moment the window became visible worked every
time (10/10). The gate is `HostTransport.awaitScriptable`; if no window appears
within the readiness budget the error says no script was sent and why (a crash
recovery dialog, for instance). Unit tests: `test/windows-host.test.ts`.

### A relative `sessionRoot` (found and fixed, #17)

`AfterEffects.launch({ sessionRoot: "rel/dir" })` made `-r` receive a relative
entry path. AE resolves it against its own working directory, ignores it
silently, and `launch` waited out its timeout (180 s) with no error. The root is
now resolved to an absolute path in `launch`. A relative *project* path is
rejected with a `TypeError` by main's `isAbsoluteProjectPath` contract (#34);
this branch does not resolve it. Tests: `test/api.test.ts` (the root) and main's
`test/project-path.test.ts` (drive, UNC, Japanese, space, relative forms).

## P5: ae-test

`@ido-bata/ae-test@0.1.0-alpha.0` installed from npm into an empty directory,
with its README's blur spec. Four things are separate:

| Question | Result |
| --- | --- |
| Does ae-test itself run on native Windows? | **Yes**, with `--fake-host`: spec load, fixtures, assertions, snapshot record and compare, `report.json`, exit codes. Fake level only; the fake host has `ADBE Fake Gaussian Blur`, not the real effect. |
| Does it accept a real Windows AE? | **No.** Unmodified ae-test with the local ae-a8n: AE cold-started and answered in 8.8 s, then `HostNotOwnedError: ... unknown ownership (no process ownership check on win32)`. The AE it started was **left running** (`close()` correctly does not quit an unowned host); it was closed by hand. |
| Do ae-a8n's Windows driver and ae-test's assertions, renders, snapshots and artifacts work on the real AE? | **Yes**, through a verification-only shim (`owned-run.mjs`, in neither package) that reports ownership by the macOS rule: no AfterFX.exe before launch, exactly one after; pid and process start time kept. Three specs, a cold start each: the blur snapshot was recorded and then matched on a second run (same SHA-256 on a fresh AE), a typed `EntityNotFoundError` was asserted, and a deliberately false `toBe` failed with the right message. Traces and PNGs were collected. |
| Teardown and recovery | With the shim, `close()` sent `app.quit` and the process was gone after every test. Without it, ae-test leaves AE running. See the ownership issue. |

One earlier run of the shim hit the persistent "second script" dialog at its
first `project.open`; the test timed out, teardown's `app.quit` also timed out,
and the test AE was force-killed by PID after the evidence was saved. A rerun
passed.

## P6: repeats and recovery

- 10 sequential sessions against one running AE: 10/10, no modal (see P3/P4).
- 8 cold starts through ae-a8n, each followed by open / info / comp / layers and
  a normal UI quit between: 8/8.
- A new `launch` against the same AE (session recreation): covered by the 10.
- Timeout continuation: an `openProject` or `renderFrame` abandoned after 20-30
  ms still finished in AE, and the next call answered, no modal.
- Recovery: a forced kill (by PID) was needed only for blocked test AEs, never
  for a passing run. An unclean AE exit makes the next start show Crash Repair
  Options; the gate waits for it (and fails with a clear message after the
  budget) rather than sending a script into it.

## Test infrastructure: do not leave AE objects in globals

Every `-r` script shares one engine (`$.engineName` is `main`). A fixture-building
JSX with a top-level `var comp = ...`, followed by anything that switches
projects, makes AE show "Object is invalid" and keep showing it (see above).
Wrap fixture scripts in an IIFE, or set the variable to `null` before the
script ends. `#targetengine` does not help (condition F).

## Not verified

- Process ownership: not implemented; `close()` never quits AE on Windows.
- A long abandoned script followed by another call through ae-a8n.
- The persistent "second script" dialog: cause unknown; behaviour with the CEP
  and ScriptUI panels off, and in Safe Mode.
- `windowsHide` removal: no observable difference was recorded.
- Whether a project built *by ae-a8n itself* (not the AE-generated fixture)
  works; the fixture here was created by AE through plain JSX.
- macOS: the shared files were touched (`driver.ts`, `transport.ts`,
  `script-invocation.ts`, `api/index.ts`); the macOS tests pass on Windows
  against fakes, and the macOS real-host path was not re-run.

## Unit tests

`npm run check` on native Windows, on the branch merged with main (`e8ade6f`):
`tsc` and `eslint` clean, `vitest` 22 files, 379 passed, 1 skipped, 0 failed.
The Windows launcher, discovery, readiness gate and relative `sessionRoot` are
covered by `test/windows-host.test.ts`, `test/api.test.ts` and
`test/entry-script.test.ts`. The failures that #16 tracked are fixed on main.
The merge also needed one test fix: `operation-timeouts.test.ts` split an entry
path on `/`, which never matched on Windows, so its delays never applied.

## Repeating this

1. No AE running; no unsaved work. Start AE normally and wait for the main
   window; close any survey or error dialog by hand.
2. `node dist/...` discovery without `installDir`: expect your install, not a
   leftover.
3. Send a JSX that writes a file next to itself, with `AfterFX.exe -r <path>`
   (path as an argument array, not quoted by hand); judge by the file.
4. Do the same through `File > Scripts > Run Script File` to separate the
   engine from the delivery.
5. `AfterEffects.launch()` against it; read `info()`; `close()` must leave AE
   running.

Quit AE from its own UI. A forced kill (by PID, never by image name) is only a
recovery for a test AE blocked by a modal or a hang, after the evidence has been
saved; it is not a pass. After one, AE shows Crash Repair Options on the next
start: choose **Continue**, never Reset Preferences.

## macOS regression risk

The shared edits are `HostTransport.awaitScriptable` (optional; only the
script-invocation transport implements it, and it returns at once off Windows),
the driver's use of it, the removal of a Windows-only branch from `#run`, and
new constructor options. `macos-host.test.ts` passes unmodified on Windows (it
runs against fakes). The macOS real-host path was not re-run.

## Process ownership (#39)

`ownership()` on Windows is `owned` only on proof, by the macOS rule made stricter
(`windowsProcesses()` lists every `AfterFX.exe` with PID, creation time and image
path through CIM; no path filter, because any instance might receive a `-r`):

- nothing was running before `launch()`; otherwise `attached`, never quit;
- exactly one `AfterFX.exe` after the probe, created after launch began, whose
  image is this install's (case and slash insensitive; an unreadable path is not
  accepted), and whose PID is the one this transport spawned;
- re-checked in `ownership()` (so at `close()`): same PID **and** creation time
  (PID reuse), still the only instance; a list that cannot be read is `unknown`.

`close()` quits only an `owned` host, through `app.quit` (which refuses while the
project has unsaved changes unless `unsavedChanges: "discard"`), then waits for
that process to exit. Nothing in the library signals or terminates a process.

Real host (Windows 11, AE 26.5x89), by `own.mjs` against the dist build:

| Case | Result |
| --- | --- |
| no AE, cold launch | `owned` (pid shown in the evidence) |
| owned, unsaved edit, `close()` | refused (`UnsavedChangesError`), AE still running |
| owned, `close({unsavedChanges:"discard"})` | `quit: true`, 0 AE processes |
| AE already running, `launch()` | `attached` |
| attached, `close()` | `quit: false`, AE still running (same pid) |
| owned AE ended from outside mid-session | `unknown` ("pid ... is gone"), `close()` does not throw and quits nothing |

Fake process lists (`test/windows-ownership.test.ts`): two AEs at start, the only
AE not the one spawned, started before launch, other path, unreadable path, died
before the check, unreadable list, PID reuse (same pid, other start time), a
second instance appearing later, and a close that waits for exit or reports that
it did not. PID reuse and "two AEs at start" were not produced on the real host.

### P5 again, without the shim (on this branch)

Unmodified `@ido-bata/ae-test@0.1.0-alpha.0` from npm, with `@ido-bata/ae-a8n`
pointing at this branch's build (a directory junction in a temporary project; no
change to ae-test or its lockfile, no ownership override anywhere):

| Check | Result |
| --- | --- |
| ae-test starts a new Windows AE, ownership `owned` | yes (otherwise `HostNotOwnedError`) |
| apply `ADBE Gaussian Blur 2`, set `Blur` 0 → 100, render two PNGs | yes |
| snapshot compare | matched a baseline recorded in an earlier, separate AE session |
| a passing assertion and a typed `EntityNotFoundError` assertion | pass |
| a deliberately false `toBe` | fails with `expected 999, received 3`, as intended |
| AE processes after the run | 0, both runs (2 runs, 3 specs each, 3 cold starts each) |
| teardown after the failing test | `app.quit` quit AE; the next test started its own |

Not exercised: a launch that fails before a session exists (the readiness gate
timing out) under ae-test. The "persistent dialog" is #41.

### Hardening after review (still #40)

- **No pid, no ownership.** If the launcher reports no pid, a single `AfterFX.exe`
  is not tied to this session: `unknown`.
- **Fail-closed process list.** PowerShell returns one JSON document; Node
  validates every entry. A failed command, output that is not that document, a
  bad or repeated pid, a missing or invalid creation time or path field all
  throw, so nothing is claimed from the readable part. An empty list is a real
  answer ("none running"); an unreadable list is not (`parseWindowsProcessList`,
  tested case by case, plus a test against this machine's real PowerShell).
- **Exact creation times.** `Win32_Process.CreationDate` is a 100 ns kernel value;
  five reads of one process gave one value, so the old 1 s tolerance (needed for
  macOS `ps`, whole seconds) is 0 on Windows. A pid with a start time 500 ms off
  is `unknown`. (`Get-Process.StartTime` differs from CIM in the last digit; only
  CIM is used.)
- Regression tests that fail on the previous commit: no-pid and near-time pid
  reuse. The parser tests have no old counterpart: the old reader skipped lines it
  could not parse.
- Destination of `AfterFX.exe -r` vs ownership: measured and written up in #43
  (a `-r` launcher shows as a second `AfterFX.exe` for 0.3-0.7 s; a `-r` during
  startup starts a second full instance). Re-checking narrows the window, it does
  not guarantee the destination.

Re-verified on the real host with the hardened build: cold launch `owned`, unsaved
edit refused, `close(discard)` quits (0 AE); existing AE `attached` and the same
pid still alive after `close()`; owned AE ended from outside `unknown` with
`close()` quitting nothing. ae-test (unmodified npm package, **this branch's local
build**, not a published ae-a8n): 3 runs x 3 specs clean (snapshot recorded then
compared, typed error, deliberate failure, AE 0 after each run). Two other runs on
this build hit the persistent "second script" dialog at the first `project.open`
(#41); each was force-killed by PID after evidence was saved and is not counted
as a pass.

### Full creation identifier, and waiting for exit (final #40 fixes)

- `HostProcess.identity` keeps Windows' creation time as given (ISO, exactly 7
  fractional digits = 100 ns); `startedAt` (ms) remains only for "started after
  launch began". Windows identity = same pid **and** identical `identity`; an entry
  without one never matches and is never adopted as owned. macOS keeps its
  whole-second tolerance. Test: same pid, same millisecond, 100 ns apart -> unknown
  (it would have been `owned` when only milliseconds were compared).
- `close()` waits for *that process* to exit (pid + identity). A pid taken over by
  another process counts as the original having exited; a process list that cannot
  be read makes `close()` throw instead of concluding it exited. Nothing signals a
  process.
- Before/after: against the previous commit the new tests fail (sub-millisecond
  reuse, no identifier, reused pid in `close()`, a creation time with fewer than
  seven digits); with the change 42 tests in `windows-ownership.test.ts` pass and
  the whole suite is 421 passed, 1 skipped, 0 failed.

## Session marker (#43): proof of where a quit was delivered

Ownership (#40) proves which *process* this session started. `AfterFX.exe -r`
cannot be aimed at a process, so it does not prove which *instance* a quit reaches
(ae-a8n#43: a launcher is a second `AfterFX.exe` for 0.3-0.7 s; a `-r` during
startup starts a second instance). The marker proves the destination:

1. **A random id per driver** (`randomUUID()`), never reused, never logged as a secret
   (it is not one).
2. **The probe adopts it.** The probe request carries `session: {id, adopt: true}`;
   after the probe's method has run, the host stores `sessions[id] = true` in
   `$.global.__a8nSessions`. Whoever answered the probe, and only that engine,
   knows the id. This ties the marker to the instance that really processed it,
   not to a process id.
3. **The quit requires it.** `app.quit` carries `session: {id, require: true}`; the
   host checks the store *before* doing anything. No match: it throws
   `SessionMismatch` and does nothing (no project is closed, nothing is quit).
4. **Fail closed.** The driver turns `SessionMismatch` into
   `{quit: false, reason: "quit refused: it reached a different After Effects
   instance ..."}` and leaves every process alone. The same happens if the answering
   instance restarted (a fresh engine has no marker).
5. **Nothing from After Effects is kept.** The store is a plain object whose values
   are the boolean `true`. No item, comp, layer or project ever lands in the
   persistent engine (the "Object is invalid" lesson).
6. **Several sessions share an instance**: the store is a map by id, so a second
   probe does not erase the first session's marker.
7. **macOS is unchanged.** Only a transport that sets `verifiesDestination` gets a
   `session` field at all; `ScriptInvocationTransport` does so on win32 only.
   `DoScriptFile` addresses the application by bundle, so it keeps its behaviour.

What it does *not* do: it does not make the probe itself safe against a
mis-delivery (the probe is read-only and only adopts a marker), it does not prove
ownership of the process (that is #40; the marker is a second, independent
condition), and it does not protect `project.open` with `unsavedChanges: "discard"`
against landing in the wrong instance (only `app.quit` requires the marker; extending
it is a one-line change per method, left out until it is wanted). A restart of the
instance that answered the probe loses the marker, so a quit then refuses; that is
the intended direction.

Tests (`test/session-marker.test.ts`, two fake After Effects behind one delivery
path): a quit mis-delivered to the other instance refuses and quits nothing in
either; a restarted engine refuses; distinct random ids and two sessions on one
instance; only the probe adopts and only the quit requires; the engine holds only
booleans; and a transport without `verifiesDestination` sends no `session` at all.

### A `-r` launcher is not a second instance (found by the #41 loop)

In an interleaved experiment, one `close()` returned `quit: false` ("2 instances
running") and the test AE was left running. The second `AfterFX.exe` was the `-r`
launcher of the call made half a second earlier: a launcher is listed next to the
running AE for 0.3-0.7 s (measured 6/6) and `close()` re-checks ownership right
after the last call. That is the safe direction (nothing was quit) but it breaks
teardown. Fix: the transport remembers the pids of the `-r` launchers it spawned,
the process list carries each process's parent pid, and a listed process is left
out of the instance count only if its pid is one of those **and** its parent is
this process. The AE this transport started is never left out; a stranger that
reuses a launcher's pid has another parent and still counts. Tests (fail before,
pass after): a spawned launcher beside the owned AE keeps it `owned`; the same pid
with another parent, and a child of this process that was never spawned, make it
`unknown`. Real host: 30 cold open / info / close runs, `close()` quit every one.

Real host (Windows 11, AE 26.5x89), `marker-real.mjs` against this branch's build:

| Step | Result |
| --- | --- |
| cold launch through ae-a8n | `owned`; the probe adopted the session id in that AE's engine |
| a second driver that never probed asks the same AE to quit with `require` | `SessionMismatch: this After Effects instance did not answer the probe of this session, so app.quit was not run`; the AE kept running (same pid) |
| the owning session's `close()` | marker found, `quit: true`, 0 AE processes |

`$.global.__a8nSessions` works in the real engine (it is the real global object;
the fake now persists one per instance). ae-test (unmodified npm package, this
branch's local build): 2 runs x 3 specs, snapshot compared equal to a baseline
recorded in a much earlier session, typed error and deliberate failure as expected,
0 AE processes left after each run.

## Read-only host probe (T086, #67)

`probeWindows` reads the facts the Windows backend has to decide on and turns
them into `A8N-*` checks. The commands are `Get-CimInstance`, the process's own
session id and identity, the console user, the After Effects uninstall entries,
`tasklist /FI "IMAGENAME eq AfterFX.exe"`, and `net user <name>`. It starts
nothing, writes nothing and sends nothing to After Effects.

Run on the Windows host on 2026-11-10, `scripts/windows/probe.mjs` at commit
`f9f87ef`:

| Fact | Value |
| --- | --- |
| OS | Windows 11 Home Insider Preview 10.0.29704 (the machine has been updated since the table at the top) |
| Session | 1; current and console user `UUU\basic` |
| After Effects | registered twice under `D:\4_apps\adobe` (26.0 and 26.5) |
| Running AE | `AfterFX.exe` pid 8028, session 1 |
| Result | `status: "blocked"`, exit 3, one check: `A8N-AE-001` |

`A8N-AE-001` is the intended result: the host is the developer's own signed-in
session with After Effects open, so no test AE may be started. `A8N-SESSION-003`
did not fire because the probe was asked for `isolation: "remote-host"`, where
the console user and the agent user being the same is expected.

Level: `verified on real host` for the probe's facts and for its refusal. It
verifies no isolated backend — nothing was launched — and this host is not a
dedicated one yet.

Found by this run and fixed in `f9f87ef`: Adobe registers a 32-bit uninstaller,
so the 64-bit `Uninstall` keys alone reported "After Effects not found" on a
host that has it. The probe now reads `WOW6432Node` and `HKCU` too and collapses
duplicate registrations. Two versions under one Adobe root are a normal upgrade
and are not reported as ambiguity.

## In-session agent (T088, #70)

The agent is a `bin`-style entry point, not a service. It must run inside the
dedicated user's own signed-in desktop session; a session-0 service or an SSH
session has no GUI and the agent refuses to start there.

On the Windows target, after `npm run build` (or from an installed package):

```bat
node scripts\scripts/windows/agent.mjs ^
  --channel \\controller\share\a8n ^
  --key-file C:\ProgramData\ae-a8n\agent.key ^
  --agent-id ae-a8n-agent ^
  --host WIN-AE-01 ^
  --user a8n ^
  --session-id 1 ^
  --version 0.1.0-alpha.1
```

- `--channel` is the same directory the controller uses. The agent reads
  `jobs/<jobId>/`, claims through `claims/<jobId>.json`, and publishes through
  `results/<jobId>/result.json`. A missing or unreadable channel exits non-zero
  with the reason on stderr. The controller creates the run directory before it
  publishes `job.json`, so a run directory with no manifest is a submission in
  progress: the agent claims, refuses and runs nothing until `job.json` exists.
- `--key-file` is the channel key provisioned out of band to both sides. Jobs,
  results and claims carry an HMAC-SHA256 with domain separation; the agent
  refuses a job it cannot attribute before the executor sees it. The key file is
  refused if it is a symlink, larger than 4 KiB, or (on POSIX) readable by group
  or others. Its confidentiality is the trust anchor: anyone who can read it can
  forge work.
- `--session-id` must be the interactive session id (not `0`); the agent checks
  this before it polls anything. The flag is a claim: the agent measures its own
  session through `GetCurrentProcess().SessionId` and refuses when the two
  disagree or the measurement fails.
- Start it from the dedicated account's own logon (for example a shortcut in
  that account's Startup folder), not from a scheduled task with "Run whether
  user is logged on or not". The latter has no interactive desktop.
- The agent never reads or writes a credential. Adobe sign-in stays a human
  setup step; GUI recovery and process ownership are T089/T090.

### What the review of the job-execution boundary changed (#70, PR #77)

| Risk | Change | Test |
| --- | --- | --- |
| Any channel writer could make the dedicated user execute code | jobs and results are HMAC-signed; the issuer must hold the channel key | `windows-auth`, `windows-agent`, `windows-runner` |
| A planted claim denied a job while looking like another agent | claims are signed; an unsigned, foreign-key, misplaced, oversized or vanished claim is `claim-unauthenticated`, recorded in `diagnostics/claims/<jobId>.json`, never run and never released | `windows-agent`, `windows-agent-main` |
| A timed-out native job might run later and a recycled PID could be killed | on timeout the process creation time is read again; nothing is killed unless it still matches, and the outcome stays `unknown` | `windows-executor` |
| The claimed session id was taken at face value | the OS measurement must agree, or the agent exits before polling | `windows-agent-main` |
| A result could belong to another payload | the controller requires the result's `payloadSha256` to match the job | `windows-agent` |
| Oversized documents could exhaust the agent | caps on job (64 KiB), result (1 MiB), payload (1 MiB) and claim (16 KiB), enforced before parsing and in the channel | `windows-job`, `windows-agent`, `windows-channel` |
| The manifest repeated unverified agent facts | agent identity in the manifest comes from the verified signed result; `agentVerified` says whether it did | `windows-runner`, `windows-manifest` |
| An agent polled between the run lock and `job.json`, refusing a valid submission | a run directory with no manifest is `not-ready`: nothing is claimed, refused or run, and the job is picked up on a later poll | `windows-agent`, `windows-e2e` |

Level: `automated test` against the in-repo fake. **Nothing in this section is
`verified on real host`.** In particular, unproven on Windows: that NTFS/SMB
ACLs keep the key file from other accounts, that `O_EXCL` is atomic over the
share, how junctions and symlinks behave for the key and claim files, and that
the PowerShell session measurement returns the interactive session under the
dedicated account. Those are T092 rows; until they pass, the Windows path is
`fake/mock only`.

## 2026-11-10: what a second real host reached

Evidence, host identity, tarball hash and repeat steps:
[evidence/windows-2026-11-10/README.md](evidence/windows-2026-11-10/README.md).
Windows 11 build 29704, After Effects 26.0 and 26.5 installed, AE **not
running**, the only account being the console user.

| Reached | Not reached |
| --- | --- |
| `npm ci` + build, `npm test` green (`46` files, `729` passed, `5` skipped) on `74@d6d24fc` | an isolated, non-console session (no second account yet) |
| `npm pack` from `86@79d8ab1`, clean-consumer install, `bin` linked, `--version` | non-interference measurement |
| `doctor` and `test` refuse with `A8N-SESSION-003` (console user), exit 3, with a human remedy | ownership and destination proof against a real AE |
| `report` exit 1 with no runs, `recover` exit 0, `test` with no command exit 2 | recovery from a real crash or dialog |
| CLI and package work on Windows from the installed tarball | the extension call through the Windows agent (T091) |

Three defects existed only on this host and are fixed on `74`: a POSIX
key-permission test that hangs on win32, two launch tests that reached the real
synchronous PowerShell/CIM process list (515 ms measured, past the 5 s default
under the suite), and the gate's POSIX-only half. See §3 of the evidence file.
None of them is visible in CI — the Windows CI job runs six release-tooling
files, not the suite.

Correction to an earlier observation in this program: a six-step
`setup --dry-run` printout was produced by a checkout whose `dist/` predated
`562d8f1` (setup moved off the CLI branch). From the packaged CLI on
`86@79d8ab1` the answer is `setup is not implemented in this increment
(issue #56)`, exit 7. The six-step row is not claimed here.

## 2026-11-11: the basic isolated path ran on this host

Correction to the paragraph above: the sentence "until they pass, the Windows
path is `fake/mock only`" described the job-execution boundary at the time it
was written. On 2026-11-11 the basic path crossed it on the real host, twice.
The evidence is
[evidence/windows-2026-11-10/README.md](evidence/windows-2026-11-10/README.md)
("Update, 2026-11-11") and `FINDINGS.md` there.

| | |
| --- | --- |
| Build | `integration/win-cli` `d5dea95` + PR #91 `c857a4c`, merged as `4bf9ea0` |
| Tarball | `0.1.0-alpha.1`, sha256 `1729e255463b0aa8ed8a730b701de8bfc2d49133b51895adb163a2aafe8b7563` |
| Runs | `20261110T155448Z-9190f1a0`, `20261110T155806Z-3f927bed` — both `ok`, no problems |
| `AfterFX.exe` | 0 before / 1 during / 0 after, both runs |
| Ownership | `owned`, a pid this run started, the only instance |
| Steps | launch, ownership, version, project, project info, create comp, add text layer, comp info, layers, render frame 0, ownership, close — all `ok`; frames byte-identical between runs |
| Quit | `quit: true`, ownership still `owned` at the moment of quitting |

Level: **`verified on real host` for this basic path only.**

### What this does not prove

- **The session was not isolated from a dedicated account.** The agent ran as
  `UUU\basic`, session 1, which is also the console user. The backend delivered
  a signed job to an in-session agent and that agent started AE; it did not
  create or use a second, non-console session. Non-interference (row 13) is
  still **UNVERIFIED** and the dedicated-account properties above (SMB ACLs,
  `O_EXCL` atomicity, junctions, PowerShell session measurement under another
  account) are still unmeasured.
- Destination and ownership proof: `manifest.json` recorded
  `destinationProof: "unproven"` and `ownershipProof: "unproven"` (T090/#72).
- Recovery from a crash or a hung dialog was not induced (row 15).
- No `ae.call` / extension method ran on this host (T091); extension methods
  remain `fake/mock only`.
- The release tarball for `0.1.0-alpha.2` is not this one. It differs by the
  version string, the late-result fix (#90) and the `icacls` path fix; the
  acceptance was **not** re-run against it.

Rows 12–17 of the 2026-11-10 matrix keep the status they had, except row 14
(ownership against a real AE on the isolated backend) is now **PASS for the
basic path**, with the ownership proof still unproven.

## 2026-11-12: job-protocol hardening follow-up (#93, T095–T105)

The 2026-11-11 independent review found defects in the Windows job protocol.
This section records what changed and — more importantly — what is still
**not** proven. Every change below is `automated test` against the in-repo
fake host and `DirectoryChannel` on a local filesystem. **No real Windows
host was available for this work.** The schema-touching changes (signed job
`target`/`deadline`, signed session markers, per-instance presence) change
the bytes on the wire; the 2026-11-11 real-host acceptance does **not** cover
them. T092 must be re-run on a real Windows host before any release carrying
them is called `verified on real host`.

### What changed

| Task | Change | Level |
| --- | --- | --- |
| T095 | Jobs carry a signed `target: {id, host, user}`. An agent that is not the target steps aside before claiming (`not-for-us`); an absent target keeps the one-agent rule for one release. | automated test |
| T096 | On transports that cannot aim a delivery (`verifiesDestination`), every call after the probe now carries `session.require`, so a mis-delivered call is refused inside the instance before anything runs — not only `app.quit`. Attached sessions remain callable *by design*: the marker binds calls to the instance that answered this session's probe, which is the strongest binding the transport offers. | automated test (fake AE) |
| T097 | The controller's deadline is signed into the job (`createdAt + timeoutMs`); the agent refuses a job past it even inside the 10-minute replay window, so `recover --force` cannot re-enable abandoned work. | automated test |
| T098 | `session-marker.json` is HMAC-signed with the channel key over a domain-separated field list; destination proof verifies the signature before comparing names. Unsigned or forged markers stay `unproven`. | automated test |
| T099 | Destination proof uses the agent identity from the signed result, falling back to the verified heartbeat — never the configured `ae-a8n-cli`/`sessionId: 0` placeholder. No verified identity means `unproven`. | automated test |
| T100 | Claim takeover now reads the claim path back and proceeds only when the bytes are exactly the agent's own signed claim. This narrows, but does not eliminate, the unmeasured `O_EXCL` assumption — see residual risks. | automated test |
| T101 | `icacls` parsing reports *why* it failed (no entries, a colon without a rights token, empty output) and every caller refuses with that named reason; localized summary lines are still skipped by shape, never by wording. | automated test |
| T102 | Presence is one file per agent *instance* (`agents/<id>.<instance>.json`). The controller scans `agents/`, authenticates every heartbeat, and refuses when two live instances claim the configured id. | automated test |
| T103 | A claim blocks a job only after it decodes and its signature verifies *for that job*. Unsigned, foreign-key, unreadable or oversized claims are replaced by the agent's signed claim, proven by read-back; only a claim that still is not ours quarantines the job. | automated test |
| T105 | `channelAclVerdict` takes the trusted controller/agent account set (config `user` + the controller's own account, with machine/domain/host qualifiers). Any writable ACE outside it — including `CONTOSO\Domain Users` or an arbitrary local account — refuses; an unknown trusted set refuses. | automated test |

### Residual risks — still unproven or accepted

1. **SMB `O_EXCL` / exclusive-create atomicity is still unmeasured (T100).**
   The read-back check catches the common case — two agents both "winning"
   the claim leaves only one agent's bytes at the path — but it cannot close
   a share that lets two writers interleave such that each reads back its
   own bytes inside the window. No real SMB mount was available; this stays
   a T092 measurement item. A share that silently drops `O_EXCL` AND
   interleaves writes inside one read-back window could still double-run a
   job.
2. **Claim takeover has a race.** Between the failed `createExclusive` and
   the takeover `writeAtomic`, a legitimate agent can claim the job; the
   read-back then sees *its* signed claim and this agent correctly reports
   `claimed-by-other`. The reverse — an attacker rewriting the claim
   between takeover write and read-back — lands in `claim-unauthenticated`
   (quarantine), the fail-closed direction. A signed claim for a *different*
   job id is never overwritten: it quarantines as corruption.
3. **`icacls` locale handling refuses rather than interprets (T101).**
   ACE shape (`principal:(rights)`) is locale-independent and summary lines
   are skipped by shape, but rights *spellings* this parser does not know
   already count as write access (`hasWrite` fails closed). What is
   unproven on a real non-English host: whether every localized `icacls`
   prints ACEs in the same shape at all. If it does not, the refusal names
   the line — it does not silently accept.
4. **The channel-ACL trusted set is only as good as the configuration
   (T105).** `channelTrustedAccounts` trusts `config.user` plus the
   controller's own `userInfo().username`, matched under `COMPUTERNAME`,
   `USERDOMAIN` and `config.host` qualifiers. A domain account whose
   qualifier none of those name (`CONTOSO\agent` when `user` is bare
   `agent`) is refused — fail-closed, but it means real SMB ACLs must name
   accounts the way the config does, or widen `user` to the qualified form.
   Ordinary-SMB-ACL acceptance on a real share remains a T092 item.
5. **Two live agents with one id refuse all work (T102).** That is the
   intended fail-closed answer — but it also means a forgotten second agent
   process on the host takes the channel down until stopped or given a
   different `--agent-id`. There is no automatic resolution.
6. **Clock disagreement widens the deadline's bite (T097).** The deadline
   is compared on the *agent's* clock against a controller timestamp. A
   controller clock ahead of the agent's makes deadlines later (jobs run
   longer than intended); a controller clock behind makes the agent refuse
   early. Both directions fail toward refusal or bounded overrun, never
   toward running abandoned work — but skew is not measured on a real pair.
7. **Driver `attached` sessions are callable (T096, documented choice).**
   Per-call `session.require` binds every call to the instance that answered
   this session's probe; it does not and cannot prove process ownership.
   An attached session's calls still reach the AE it probed — that is the
   documented semantic, and `stop()` still refuses to quit what it does not
   own. What changed is that a call can no longer reach a *different*
   instance than the probed one.
8. **Schema changes await T092.** Signed `target`/`deadline` fields, signed
   markers and per-instance presence filenames are wire-format changes.
   Agents and controllers must be upgraded together; an old agent ignores
   `target` (runs untargeted jobs — the compatibility rule) and cannot read
   signed markers (destination stays `unproven`). Mixed-version channels are
   safe but degrade proof; they are not verified on a real host.

## 2026-11-18: packaged 0.3.0 local real-host E2E (herdr → dedicated Windows host)

Reached through `herdr --machine Windows` (saved SSH machine `device-windows`)
into a new workspace/pane on the interactive desktop session. Commands for
file transfer used direct `ssh device-windows`; the AE runs themselves ran in
the herdr pane, i.e. the user's interactive session — not a service session.

| | |
| --- | --- |
| Source SHA | `8d7c7f0f0573a09b72000ac16e16eae1792278fe` (`release-0-3-0` HEAD) |
| Package | `@ido-bata/ae-a8n@0.3.0` tarball, SHA-256 `efa0a6a5fcbf754820f8bdd7d4cbc0b74715696939100da4925e7d30407b48dc` |
| Host | Windows 11 (build 10.0.29708.1003), user `rebui`, interactive session via herdr pane `wK:p1` |
| Node / npm | v26.13.1 / 11.20.0 (native Windows) |
| AE installs | `D:\4_apps\adobe\Adobe After Effects 2026` = 26.5.3, `...\Adobe After Effects 2027` = 27.0 (`AfterFX.exe` ProductVersion); also AE 2025 dir and `C:\Program Files\Adobe` stubs — resolution pinned by `installDir` |
| AE before run | no `AfterFX` process running; nothing of the user's was touched |

Two consecutive runs of `launch → version → project → createComp →
addTextLayer → renderFrame(0) → close({unsavedChanges:"discard"})` against
AE 2027 (`installDir` pinned), same tarball, clean consumer at
`C:\Users\rebui\ae-a8n-verify\consumer`:

| Run | AE pid | launch | render PNG | `app.quit` → close | Residual |
| --- | --- | --- | --- | --- | --- |
| win1 | 47744 | ok, owned, 76.9 s cold start | `e2e-win1\artifacts\a8n e2e win1.00000.png` (3671 B) | quit ok → process gone in 6.8 s | none (`Get-Process AfterFX` empty) |
| win2 | 47272 | ok, owned | `e2e-win2\artifacts\a8n e2e win2.00000.png` (3671 B) | quit ok → gone in 13.4 s | none |

Traces: `C:\Users\rebui\ae-a8n-verify\e2e-win{1,2}\trace.jsonl`
(session.probe ok 8.6 s; session.launch ownership "pid … is still the only
instance"; all ops ok; session.close `{"quit":true,"ownership":"owned"}`).

Level: **verified on real host** for the Windows *local* path — launch,
script delivery via `AfterFX.exe -r`, comp/layer/render, owned quit. This is
the developer's signed-in desktop, not a dedicated host: GUI non-interference
under concurrent user input was not measured here, and neither were the
isolated-session rows of #74 (T092). Those remain `UNVERIFIED`; `latest`
promotion stays blocked on them.
