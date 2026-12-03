# ADR 0010 — Console-session dialog recovery: bounded pixel press for AX-invisible surfaces

- Status: accepted
- Date: 2026-12-01
- Issue: [#337](https://github.com/ido-bata/ae-a8n/issues/337) (program), implementation tracked separately
- Spec: [`specs/dialog-perception/spec.md`](../../specs/dialog-perception/spec.md), [`specs/resilient-operation-control/spec.md`](../../specs/resilient-operation-control/spec.md)
- Relates to: [ADR-0009](0009-dialog-perception.md), [#451](https://github.com/ido-bata/ae-a8n/issues/451), [#462](https://github.com/ido-bata/ae-a8n/issues/462), [#330](https://github.com/ido-bata/ae-a8n/issues/330)

## Context

Two changes converged:

1. **Goal revision (2026-12-01).** The isolated-session acceptance path — a second GUI user, offstage, fast user switching, Screen Sharing — is withdrawn as a requirement. Recovery must be proven inside the normal user GUI session, with non-interference preserved. Data-level isolation (separate working copies, session roots) is unaffected.
2. **Measured gap.** AE 2027's modal dialogs can be completely AX-invisible: the WindowServer census lists them, AX enumerates nothing (#321, #451). ADR-0009 gave these surfaces *content* via bounded capture+OCR, but press authority stayed AX-only — so the recovery can see the dialog and still cannot dismiss it. Separately, `CGEvent` Return was measured ineffective on an AE modal (resilient-operation-control spec §確定差分), leaving coordinate-level mouse delivery as the remaining input channel.

Before designing, the existing Computer Use implementations were surveyed at source level:

- **trycua/cua — Cua Driver** (MIT): MCP-over-stdio driver that operates native apps without focus steal. On macOS it posts through SkyLight SPI; on Windows it combines window pixels + UIA/MSAA tree + an action layer with a synthetic cursor kept separate from the user's pointer.
- **openclaw/Peekaboo**: macOS CLI/MCP; AX inspection + ScreenCapture observation; background element/coordinate clicks ride Accessibility, background keyboard and foreground pointer need a separate Event Synthesizing grant. Observation is explicitly read-only with respect to focus.
- **microsoft/winappCli**: `winapp ui` drives apps through UIA *patterns* (headless/locked-session friendly); only the input-injecting verbs (`click`, `send-keys`, etc.) require an interactive desktop and fail fast otherwise.

The transferable techniques are: per-application input delivery that does not move the user's cursor or activate the target, observation that separates "what the screen shows" from "what the accessibility tree exposes", and pattern-level verbs preferred over raw input. SkyLight post is private SPI and was rejected as a dependency; Cua Driver and Peekaboo are reference implementations, not adopted components — ae-a8n keeps its own fail-closed session/identity/lease proofs.

## Decision

1. **A-SAFETY ruling: pixel-located press is eligible, under the same gate as AX press — nothing wider.** A census-only (AX-invisible) dialog surface may receive a bounded coordinate click only when all of the following hold inside one recovery attempt:
   - the surface is classified into a **measured `auto-safe` dialog class** by the existing taxonomy (the same classes `KNOWN_DIALOG_CLASSES` admits — currently the native `ui.alert` and the project conversion notice);
   - the OCR reading of that surface yields a button candidate whose text matches the class's allowed press titles (`RECOVERY_BUTTONS` plus the class's measured `extraPressTitles`), with exactly one unambiguous candidate — zero or multiple candidates refuse;
   - the surface's census row is **pid-attributed `owned`** with a window number and frame, re-verified inside the mutation lease immediately before delivery (#330/#332 contract unchanged);
   - delivery is a **single** `CGEventPostToPid` mouse click at the candidate's global-coordinate center — no focus activation, no cursor move, no keystroke, no session/HID tap;
   - a post-click re-observation is recorded as mutation evidence, exactly like the existing AX press path.
   Everything else — human-only classes, unpressable classes, unclassified windows, foreign/unproven attribution, ambiguous OCR — keeps today's behaviour: report, classify, quarantine. `DialogReading` still never feeds `chooseAction`/`chooseRecoveryWindow` directly; the press consumes a verified reading produced inside the attempt.

2. **Button localization comes from the pixel channel, honestly.** The OCR path gains word/box output (tesseract TSV) so a `DialogButtonReading` can carry `bounds` for census-only surfaces. Capture pixels → OCR boxes → scale through the capture/image ratio and the census frame → global display points. Language honesty from ADR-0009 is preserved: the languages actually used are recorded, and a reading in the wrong language set cannot produce a press candidate.

3. **Delivery vehicle: `CGEventPostToPid`, public API only.** The existing `input-post.swift` already proves `to-pid` posting for keyboard; the mouse helper gains the same `to-pid` verb. A modal-blocked app still runs a nested event loop that dispatches mouse events, so a pid-directed click reaches the dialog even while AX is unserviced — this is the mechanism the AX press cannot use. Session-tap and HID-tap clicks move the user's cursor and are **not** used by this path.

4. **Console session is the standard path; isolation is a data property, not a session property.** Nothing in this ADR requires, creates, or waits for a second GUI session. Where a stronger boundary is genuinely needed it is expressed as working-copy/session-root isolation plus the existing ownership proofs — never as a login-session precondition.

## Why these choices

- **Same gate, new channel.** The danger of pixel press is not the pixel — it is pressing the wrong thing. Keeping eligibility identical to the AX path means the new channel inherits every existing refusal (human-only, unclassified, foreign attribution, lease, identity re-check) instead of inventing a parallel policy.
- **`CGEventPostToPid` over SkyLight/session-tap.** Public SPI, already half-built (`input-post to-pid`), delivers to the target's event queue without cursor motion or focus change — the non-interference contract G6 requires. SkyLight post would be faster but is private and unverifiable across macOS revs.
- **OCR boxes over template matching.** Tesseract TSV is already the chosen engine (ADR-0009); adding box output is a bounded extension, whereas template matching would add a new unmeasured oracle.
- **No new runtime dependency.** Cua Driver/Peekaboo solve the general computer-use problem; AE needs one bounded verb inside an already-proven pipeline. Adopting a daemon would import its session model and TCC surface for no measured gain.

## Consequences

- `specs/dialog-perception/spec.md` §"Visual-class press … out of scope" is superseded: pixel press is in scope **only** through this ADR's gate. Readings remain evidence; the press path re-derives and re-verifies everything inside the lease.
- A new failure mode exists and is named honestly: OCR may localize the wrong button or none. Both refuse — a missed dismissal degrades to today's quarantine, never to a blind click.
- `input-mouse.swift`'s session-tap click remains for the context-menu contract (#368) where a real cursor move is already authorized; this ADR does not widen its use.
- Implementation refinement (#552): the console-session gate moved from the session to the channel. `MacGuiRecovery` no longer refuses construction when the target *is* the console session — AX presses, `captureWindowById`, and `CGEventPostToPid` are target-scoped and cannot disturb it. Cursor-moving delivery (`clickAt`, `pressButtonIn`'s coordinate fallback) keeps the `allowConsoleSession` opt-in, failing closed when the console owner cannot be proven.
- The Windows lane maps the same decision onto UIA patterns first (`winapp ui` survey): pattern-invocable controls are pressed by pattern, raw input only where patterns cannot reach — to be specified in the Windows spec, not assumed here.
- Real-host proof is still required: this ADR authorizes the mechanism; G2/G3 acceptance requires the recorded run (AX-invisible modal dismissed and work continued) before the goal can claim it.

## Amendment 2026-12-01 — keyboard channel measured; mouse channel disproven on real host

The first real-host runs (#552) measured the delivery assumption in decision 3 and it did not hold:

- **`CGEventPostToPid` mouse clicks do not activate AppKit buttons.** Delivered clicks at the OCR-localized OK center of a live AE 2027 `ui.alert` (single dialog, no occlusion, frontmost app) and at the OK of a plain `osascript` dialog were posted successfully (`ok:true` receipts) yet neither dialog dismissed — across nil-source, `.hidSystemState`, and `.combinedSessionState` event sources, with and without `mouseEventWindowUnderMousePointer`/`mouseEventClickState` fields. Session-tap clicks at the same points also failed while another modal owned the key window, consistent with AppKit modal-session routing, but the pid-directed mouse channel showed no activation at all.
- **`CGEventPostToPid` keyboard events do reach the key window.** A posted Return dismissed the same AE `ui.alert` (its OK is the default button), and posted keys typed into a TextEdit document — the channel works where the target is key, which a modal dialog is by definition.

Decision refinement: a dialog class may now declare `defaultKey` — the key that activates its measured safe button as the dialog default (`return` for both current auto-safe classes). The press gate is unchanged (auto-safe class, exactly one allowed-button candidate, census re-verify inside the lease, post-press re-observation); only the delivery verb differs — `input-post to-pid … key press` instead of `input-mouse to-pid … click`. The pixel click remains implemented as the channel for any future auto-safe class without a measured default, but no current class relies on it.

The same runs exposed a targeting hazard the coordinate press did not have: a key press reaches the app's *key window*, not the verified surface — with a second dialog stacked in front (the script-contention notice sat above the alert on real host), Return would have activated the wrong, possibly human-required, window. The press gate therefore additionally requires the verified surface to be the **frontmost on-screen census row** (CGWindowList order is front-to-back); a covered surface refuses rather than press whatever happens to be key.

## Amendment 2026-12-02 — timeline-class mouse: session/HID tap works, PostToPid stays absent

Follow-up measurement for G3 timeline input (#509, evidence `docs/evidence/realhost-2026-12-02/timeline-channel-matrix-509-manual.json`) on a docked AE 2027 Timeline in a normal GUI session, oracle `comp.time`:

- **`CGEventPostToPid` mouse remains mechanism-absent** — SkyLight `SLEventPostToPid` and public `CGEvent.postToPid` drags *and* clicks at the measured ruler strip produced no `comp.time` change, with and without window stamping and SLPS focus records. PR #574's verdict stands for the pid-directed mouse channel.
- **Session-tap and HID-tap `CGEvent` drags/clicks DO reach the Timeline.** Press→move→release at the ruler moved `comp.time` monotonically (e.g. frame 0→156, 156→192); a ruler click jumped the CTI to the clicked x. Both taps inject at the hardware/session event stream — they move the real cursor and land on whatever window is topmost at the point, so they carry the same frontmost-census-row requirement as the key-press path, plus the cursor-motion cost this ADR originally avoided.
- **Earlier all-channel "mechanism-absent" was a targeting failure, not delivery failure.** The Timeline panel can be open yet bound to `(なし)` — `Window > タイムライン` must bind it to the active comp — and the comp.time-active ruler strip is ~10pt tall inside the bottom panel group, which coarse probe bands missed.

Decision refinement: the channel ladder is now measured per surface class. PostToPid stays the channel for key-window keyboard and any future pixel press without cursor motion; session/HID tap is the *only* proven mouse channel for held timeline drags and is admissible only where the operation contract already authorizes real cursor movement (the #368 context-menu precedent) and the target window is attested topmost at every posted point — foreign-window topmost yields, never posts (Foreign Focus Yield). Timeline pane geometry itself still needs a product-grade locator: AX cannot see inside the AE window (#406), so candidates are workspace-XML splitter-fraction resolution plus a bounded comp.time-guided calibration probe.

## Amendment 2026-12-03 — input-independence verification; channel classes fixed

Question driving this amendment (#509/#596/#603 continuation): can real
GUI operations run with cursor, focus, and concurrent user input left
independent — and if not, which paths are non-interfering versus
shared-input-under-authorization. Full probe sources and raw readings:
`docs/evidence/realhost-2026-12-03/input-independence/`.

### Measured channel × interference matrix (this host, console session)

| Channel | Cursor | Focus | User input stream | Reaches |
| --- | --- | --- | --- | --- |
| AX actions (`AXUIElementPerformAction`, attribute sets) | unmoved (measured: 3× `AXPress` on a background app's button, cursor bit-identical) | unmoved (frontmost stayed Finder throughout) | untouched (focus-watch key tap: 0 events, 0 programmatic, 55/55 identical samples) | AX-exposed elements only; cannot express pixel drags on custom-drawn UI |
| `CGEventPostToPid` keyboard | unmoved | unmoved | untouched | target pid's key window — verified reaching a plain probe window on a virtual display (`keyDown 'a'` delivered); **does NOT reach AE's normal responder chain** (see below) |
| `CGEventPostToPid` mouse | unmoved | unmoved | untouched | **mechanism-absent** — no delivery to AppKit buttons or plain windows, reconfirmed on virtual display |
| Session/HID-tap `CGEvent` | **moves real cursor** | can activate target | shares HID stream | everything topmost at the point — only proven channel for held drags (timeline ruler) |
| Virtual display + session/HID tap | moves cursor onto invisible display | unmoved (measured) | n/a — no delivery | **nothing** — window received zero events |
| Virtual display + `CGEventPostToPid` key | unmoved | unmoved | untouched | target pid's key window on that display |

### `SLVirtualDisplay` bring-up (private SkyLight SPI, measured)

`CGVirtualDisplay` never came online in earlier probes; the parallel
SkyLight classes do: `SLVirtualDisplayConfiguration` →
`SLVirtualDisplayMode` → `SLVirtualDisplaySettings` →
`SLVirtualDisplay initWithConfiguration:error:` →
`applySettings:error:`. Result: a managed display (`displayID` assigned,
`CGDisplayIsActive/Online` = 1, `SLSCopyManagedDisplays` lists it, its
own managed space `id 48`) at `{{1710,0},{1920,1080}}`, lifetime bound
to the creator process. `system_profiler` reports it as a real
display. Two SPI traps recorded: `sizeInMillimeters` is `{float,float}`
(not `CGSize`), and `CGWindowList` bounds are per-space — windows on
non-visible Spaces report that space's arrangement, not the active one.

### Verdicts

- **Non-interfering paths exist but are coverage-limited.** AX actions
  and pid-directed keyboard measurably leave cursor, focus, and the
  user's input stream untouched — including on the virtual display.
  The AX row is now backed by a dedicated real-host probe
  (`ax-independence-509.json`): three `AXPress` actions on a
  deliberately backgrounded probe app all delivered (host logged
  `PRESS 1..3`) while a 0.2 s focus-watch witness recorded 55/55
  identical samples — frontmost Finder, cursor `(927,742)`, zero key
  events of either origin. Neither channel can express the timeline
  ruler drag: the ruler is
  custom-drawn, AX-invisible (#406), pid-posted mouse is
  mechanism-absent, and — measured next — pid-posted *keyboard* does
  not reach AE's normal UI either.
- **Pid-posted keyboard is mechanism-absent for AE's normal UI
  (measured 2026-12-03, `scripts/poc-keyboard-timeline.mjs`,
  evidence `docs/evidence/realhost-2026-12-03/keyboard-timeline-509.json`).**
  On owned AE 2027 with a comp open in the viewer, 3 layers selected,
  and the app frontmost: `input-post to-pid` presses of Tab×0–10
  followed by Right produced zero `comp.time` deltas; all of
  right/left/pageup/pagedown/up/down/home/end produced zero frame and
  zero layer-selection deltas; Escape did not deselect; and a Cmd+S
  chord opened no Save dialog (census window count unchanged). The
  same channel previously dismissed an AE *modal* with Return —
  modal key-window delivery works, normal responder-chain delivery
  does not. This matches the menu-channel finding (to-pid Cmd+Shift+S
  never opened the dialog) and closes the last hypothesized
  non-interfering route to timeline operations: **no keyboard path
  exists**; the shared-input session/HID tap remains the only proven
  channel for held drags and discrete timeline keys.
- **Virtual display is rejected as an input-isolation mechanism at
  this SPI level.** It supplies geometry, a managed space, and a place
  for windows — but no pointer routing: HID/session-tap clicks moved
  the global cursor onto it and delivered nothing, and pid-posted
  mouse delivered nothing. Making it input-live likely requires
  vendoring framebuffer/backend content and activating its space —
  unresolved, BetterDisplay-scale effort. It is not adopted as a
  dependency; the finding is recorded so the option is not re-derived.
- **The shared-input path stays exactly as scoped.** Session/HID-tap
  remains the only proven channel for held timeline drags, admissible
  only under the existing disposition: per-op-class authorization,
  frontmost-census attestation at every posted point, Foreign Focus
  Yield, honest cursor-motion cost. Its interference is inherent —
  the cursor leaves the user's screen and the target may activate —
  so runs of it are explicit-authorized events, not background work.
- **Codex Computer Use survey (binary-level).** The reference
  "focus-free" implementation injects no OS input at all: no
  `CGEventPost*`/warp/`IOHIDPost` import in any of its binaries.
  Actions are `AXUIElementPerformAction` + Apple Events; perception is
  ScreenCaptureKit + window census; its event tap only *records* user
  input. This confirms the platform truth the matrix shows: macOS
  offers element-scoped action channels that never touch the input
  stream, and pixel-level input only through the shared HID/session
  stream.

### Consequence for #603

The production-path real-host proof of `timeline.scrub` cannot be made
non-interfering with any currently measured channel. It proceeds either
as an explicitly authorized shared-input run (bounded cursor excursion
on the console session, Foreign Focus Yield active) or waits on further
virtual-display SPI research that is out of scope here. The
disposition's verification level stays `automated test` until one of
those lands a `verified` run.
