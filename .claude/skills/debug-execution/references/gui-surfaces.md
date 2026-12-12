# GUI surfaces and non-intrusive Computer Use

Read only when actual UI or an unexpected surface matters. Verify installed provider, permissions, session and behavior. For platform details read **one relevant reference** below.

## Observation and action

- Identify PID/start identity, instance/session, surface ID and owner relationship, including separately hosted dialogs. Refresh after restart/navigation; no stale coordinates.
- Combine supported semantic tree, window capture, events and process/log state as needed. Occlusion, minimized/custom/secure windows and blocked providers can defeat one source. Missing tree nodes do not establish absence.
- Use the designated qualified backend's semantic actions. No automatic alternative backend or dispatch route. Coordinate/real input requires separate explicit authorization and fresh geometry, scale and hit target. Apply the read-only foreground/focus observation and explicit authorization boundary from SKILL.md; do not blindly restore focus over user activity. No private injection or implicit global-input fallback.
- Check desktop/session state: screen lock, disconnected RDP, Session 0, absent interactive login/WindowServer or compositor can produce black capture or missing UI. Distinguish environment unavailability from application failure; no unlock/bypass. Capture only relevant surfaces; redact secrets.

## Dialog lifecycle

1. Register observers before launch or triggering action. Observe startup/error/crash repair, updates/licensing, overlays, file/save dialogs, menus and relevant OS/helper alerts. Use a bounded controller independent of the blocked call.
2. Identify dialog owner, text/role and action consequences. A known authorized benign action can be automatic (e.g. acknowledge recorded test error, choose fixture path); OK/Continue labels alone confer no authority.
3. If API/AX/UIA stalls, observe other windows/processes through an independent route with deadline. Reconcile effects before retry; no parallel blind calls. If unavailable, return BLOCKED; mandatory native verification does not allow a foreground fallback. A separately requested, explicitly approved exceptional operation is not an automatic recovery route.
4. If blocked by protected prompt, unsaved data, unknown owner or unavailable desktop, leave unsafe action pending; state precise remaining requirement and continue independent work. On cancellation apply the hard-timeout contract and owned PID + start identity rule; never kill by app name.
5. Check resumed app, expected postcondition, remaining surfaces and preserved user state. Distinguish actual native evidence from headless/mock results.

## Platform references

- Browser or Electron: [Web and hybrid](web-hybrid.md).
- macOS: [macOS](macos.md).
- Windows: [Windows](windows.md).
- Linux / WSL: [Linux](linux.md).

No provider name implies background safety; verify actual effects. Platform references describe candidate interfaces, not universal support.
