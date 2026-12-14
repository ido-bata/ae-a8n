# Qualified background Computer Use

Use CLI/API/headless first when equivalent. For actual native GUI, the standard first candidate on macOS is [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) (standalone CLI and official `cua-driver` Skill); see [macOS](macos.md) for its command and admission contract. On other platforms the first candidate remains [agent-desktop](https://github.com/vercel-labs/agent-desktop), a harness-independent CLI. Only that platform's designated qualified default is eligible without separate method approval. Other GUI backends listed in platform references are approval-gated alternatives, never automatic fallbacks. This is a recommendation, not an assertion of local support. Provision the selected version via existing project toolchain, record its version and qualified command surface. Do not research or install every backend each run.

## Admission and commands

Use an existing qualified project entrypoint with the [hard timeout](hard-timeout.md) contract. Do not run raw backend commands outside it. At initial qualification or version changes check installed `agent-desktop version`, `status`, `skills get desktop`, `skills get platform` and command help; no permission requests. Resolve the management root using the [project-local temporary artifacts contract](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/references/temporary-artifacts.md). Set AGENT_DESKTOP_HOME to its absolute .tmp/runs/<attempt-id>/agent-desktop path before starting any invocation, confirm state root, and keep captures/logs there. Use a separately owned app instance, session and refmap.

The following examples are for agent-desktop; use the platform-specific Cua Driver reference on macOS. Example argument vectors within that entrypoint (actual IDs/refs from observations, quote refs in PowerShell):

- `agent-desktop list-apps`, `agent-desktop list-windows`
- `agent-desktop snapshot --window-id <id> -i --compact`
- `agent-desktop click <ref>` or `agent-desktop set-value <ref> <value>` ONLY if the exact backend action is qualified as semantic and no-input.
- `agent-desktop get <ref> --property value` to verify; bounded wait only.
- `agent-desktop screenshot --window-id <id> <absolute-.tmp-path>` only if target capture and non-activation are qualified.

Allowlist exact commands/arguments and verify target, focus and user state. Stale/ambiguous refs require observation; reconcile before retry. Backend spawn/daemon and app launch must be inside the ownership/timeout boundary; no reuse of a shared daemon. A headless flag does not prove non-interference.

## Explicit authorization boundary

Deny every non-default GUI automation method unless the current owner interaction explicitly authorizes the named alternative method and bounded target/scope. This includes already qualified alternatives, raw native APIs, ad-hoc automation, GUI test runners with OS input, and scripts or delegated agents invoking them indirectly. Equivalent non-GUI CLI/API/unit/headless/offscreen verification is not an alternative GUI automation method. The approval does not waive qualification, ownership or hard timeout.

A mandatory real-device/native verification, acceptance criterion, release gate, request to run tests, or instruction to continue until complete is **not** approval for an alternative or foreground operation. If the default route fails or lacks coverage, stop that GUI route and report BLOCKED/NOT_RUN, including the exact unmet property. Foreground is never a debug fallback. An exceptional foreground action requires a separate express request/approval naming foreground takeover and the exact bounded action. Do not ask for blanket approval, assume authorization from availability, or run an intrusive probe first.


Real or synthetic OS mouse/keyboard/HID/coordinate events (including targeted PID dispatch, virtual displays and probes), foreground/focus/activation, window-layout changes, clipboard mutation and permission requests require explicit current-interaction owner approval for the host/session, app, candidate, operations and bounded scope/time. Approval is separate from release merge approval. General development/debug instructions, idle detection, past permission, parent-agent approval and delegated authority do not substitute. Do not use a different host or tool to circumvent it.

Deny by default press, focus, focus-window, --headed, --force, coordinate/mouse/drag/hover, global capture, clipboard changes, permission requests, unapproved alternative methods and unknown action chains. Deny before execution; observing or restoring focus afterward is not enforcement. Inspect nested commands, wrappers, test scripts, subprocesses and delegated execution; do not admit an opaque route. Do not allow batch/MCP/FFI or raw shell to bypass the same checks. Read-only discovery and previously qualified semantic actions are allowed within task authority. If authorization is absent, return BLOCKED for input-required work; do not execute a probe to discover whether it interferes.

Backend qualification must exercise safe synthetic fixtures, check actual non-interference and state transitions, and reject unknown/fallback actions before execution. Record platform, app/framework, backend version and capabilities. Tests for unauthorized real input prove denial without injecting it. Do not enable an unqualified route. Existing isolation, harness or tool permissions must actually enforce the allowlist; if bypass cannot be prevented, do not claim enforcement or admit the route.

Sources: [quick start](https://agent-browser.dev/desktop/quick-start), [commands](https://agent-browser.dev/desktop/commands), [platform documentation](https://agent-browser.dev/desktop/platforms/windows), [upstream](https://github.com/vercel-labs/agent-desktop). Use installed version-matched help, not assumed syntax.
