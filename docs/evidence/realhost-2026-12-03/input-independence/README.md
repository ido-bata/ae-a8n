# Input-independence measurements — 2026-12-03

Host: MacBook Pro arm64, macOS 27.2.1, single built-in Liquid Retina
display (logical 1710x1112 pt). All probes ran in the console GUI
session of user `rebui`; no second GUI session, no isolated user.

Probe sources in this directory:

- `vtest.m` — creates an `SLVirtualDisplay` (private SkyLight SPI),
  places a logging `NSWindow` on it plus a second window, logs every
  event the app actually receives (`sendEvent`, `mouseDown`, `keyDown`).
- `drive.swift` — samples frontmost app (first layer-0 onscreen
  CGWindow owner) and cursor position, posts HID-tap / pid-post mouse
  and pid-post key events.
- `slvdisp5.m` — minimal `SLVirtualDisplay` bring-up used for the
  first geometry-only probe.

## Virtual display bring-up (measured)

`SLVirtualDisplay` + `SLVirtualDisplayConfiguration` +
`SLVirtualDisplayMode` + `SLVirtualDisplaySettings` via dlopen'd
SkyLight:

- `initWithName:vendorID:productID:serialNumber:sizeInMillimeters:
  maximumSizeInPixels:chromaticities:error:` — `sizeInMillimeters`
  is `{float,float}` (not `CGSize` doubles; wrong layout fails with
  "Invalid size in millimeters").
- `applySettings:error:` → `displayID` assigned, `CGDisplayIsActive/
  Online` = 1, bounds `{{1710,0},{1920,1080}}` (right of main display).
- `SLSCopyManagedDisplays` lists both displays; the virtual display
  owns its own managed space (`ManagedSpaceID 48`, current).
- `system_profiler SPDisplaysDataType` shows `vtest-virtual`
  1920x1080 as a real display.
- Lifetime is bound to the creator process (`destroy`/dealloc).

## Delivery measurements (vtest pid, window on virtual display)

Window `VTEST` at CG bounds `{2310,380,500x400}` on display
`{{1710,0},{1920,1080}}`, `onscreen=1`. Baseline before each probe:
frontmost = user's app (Tarn), cursor on main display.

| Probe | cursor after | frontmost after | window events |
| --- | --- | --- | --- |
| HID-tap click+drag at window center | moved to `(2590,580)` — onto the invisible display | unchanged | **none** (no `sendEvent`, no `mouseDown`) |
| `CGEventPostToPid` mouse click+drag | unchanged `(901,714)` | unchanged | **none** |
| `CGEventPostToPid` key `a` down/up | unchanged | unchanged | **`EVT keyDown chars=a`, `win=VTEST`** |

Reproduced twice (display ids 8 and 9). The app's key window is the
virtual-display window, so pid-directed keyboard reaches it with zero
cursor/focus/user-stream interference.

## Coordinate-space note

`CGWindowListCopyWindowInfo` bounds are reported per-space: windows on
non-visible Spaces returned origins at negative x (e.g. `{-3456,732}`,
`{-1762,38}`) that match no current `CGDisplayBounds`. Input probes
must use the active space's arrangement; stale/foreign-space bounds
are meaningless for posting.

## Codex Computer Use binary survey (same date)

`~/.codex/computer-use/Codex Computer Use.app` — every Mach-O in the
bundle (`SkyComputerUseService`, `SkyComputerUseClient`,
`CUALockScreenGuardian`, installer plugin) inspected via `nm -u` and
`strings`:

- No `CGEventPost*`, `CGEventCreateMouse/Keyboard`,
  `CGWarpMouseCursorPosition`, or `IOHIDPost*` import anywhere.
- Action surface: `AXUIElementPerformAction`, Apple Events
  (`com.apple.security.automation.apple-events` entitlement),
  `AXUIElementSetAttributeValue`-class attributes.
- Perception: ScreenCaptureKit (`SCStream`, `SCShareableContent`,
  `SCDisplay`), `CGWindowList*`, AX tree walks.
- `CGEventTap*` appears only for *recording* the user's own input
  (RecordAndReplay feature), not injection.
- Ships `CodexComputerUseAuthorizationPlugin` (SecurityAgentPlugins)
  so it can operate through the lock screen.

Conclusion: the focus-free mechanism that exists on macOS is the
**Accessibility action surface** — element-scoped verbs, never pixel
input. It cannot express a drag on a custom-drawn control.

## Follow-up: pid-posted keyboard vs real AE (same date)

`scripts/poc-keyboard-timeline.mjs` +
`scripts/poc-keyboard-timeline-extension.mjs` +
`scripts/isolated-session/cursor-pos.swift` asked whether the
pid-directed keyboard channel that works on a plain probe window also
drives real After Effects UI. Evidence:
`../keyboard-timeline-509.json`.

On owned AE 2027 (comp open in viewer, 3 layers selected, app
frontmost, workspace すべてのパネル, timeline panel live):

- Tab×0–10 then Right: zero `comp.time` deltas at every depth —
  keyboard focus could not be reached by Tab cycling.
- right/left/pageup/pagedown/up/down/home/end: zero frame deltas and
  zero layer-selection deltas.
- Escape: did not deselect (canary).
- Cmd+S: no Save dialog appeared (census window count unchanged) —
  even app-level menu chords do not arrive.
- Cursor unmoved and frontmost stable across every probe, in both
  AE-frontmost and foreign-frontmost phases — the channel is
  non-interfering precisely because it delivers nothing to AE.

Verdict: `CGEventPostToPid` keyboard reaches plain AppKit windows but
is **mechanism-absent for AE's normal responder chain** (modal
key-window delivery, e.g. Return on a dialog, remains the sole
exception). No non-interfering keyboard route to timeline operations
exists; session/HID tap stays the only proven input channel there.

## Follow-up: AX action independence, measured (same date)

The matrix's AX row previously rested on the Codex channel analysis
above. `ax-independence-509.json` (+ `ax-focus-watch.log`,
`ax-host-presses.log`) is the dedicated real-host measurement:

- Host: `ax-host.swift` — an NSWindow + NSButton probe app that never
  calls `activate()`, so it runs as a background process.
- Driver: `ax-press.swift` — depth-first AX walk +
  `AXUIElementPerformAction(kAXPressAction)`.
- Witness: `focus-watch.swift` — 0.2 s samples of frontmost app,
  cursor position, and a listen-only key-event tap (total and
  programmatic counters).

Result: 3/3 presses delivered to the background app (host logged
`PRESS 1..3`) while all 55 witness samples were identical — frontmost
Finder, cursor `(927,742)`, zero key events of either origin. AX
actions are measured non-interfering on this host; the coverage
limit (AX-exposed elements only, no pixel drags on custom-drawn UI)
is unchanged.
