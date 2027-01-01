---
name: debug-execution
description: Choose a bounded, non-intrusive debug/verification route before native app launch, observation or interaction, even if no tool is named. Not for pure logic diagnosis or a new verification gate.
---

# Debug Execution

Layer: **Practice**. Preserve behavior and the user's working environment.

## Deny by default

**Mandatory real-device/native/GUI verification, release gates and requests to finish never authorize foreground takeover or other GUI methods.** Before launch, require independent deadline-bound termination of all task-owned processes; see [hard timeout](references/hard-timeout.md). Unqualified routes are BLOCKED.

1. Prefer CLI/API, targeted tests, traces and headless/offscreen execution when equivalent.
2. Actual native UI: only the designated qualified [background backend](references/background-backend.md) via its admitted project entrypoint. On [macOS](references/macos.md) use Cua Driver and its installed official Skill; elsewhere use agent-desktop. Do not wait for tool-name instructions. Live GUI is not headless.
3. Do not create a VM, extra login session, daemon or automation stack by default. Never silently fall back to foreground input; foreground is never a debug fallback, even when evidence is mandatory.

All other GUI methods, raw APIs, scripts and real/synthetic OS input (even in isolated sessions), activation, focus, clipboard changes and permission requests require separate explicit current-interaction owner authorization of the exact action/method and scope. Qualified alternatives still require approval. Foreground action is exceptional and must be separately requested, not inferred from debug requirements. No indirect or delegated bypass. If the default fails, mark required evidence BLOCKED/NOT_RUN, keep the gate blocking and continue independent work; never claim PASS.

Measure foreground/focus before and after qualified actions; on unexpected change stop that route. Detect transient activation too; restoration is not non-interference. Protect pointer, keyboard, clipboard and user windows. Unverified non-interference is not Level 2 proof. Track PID + start identity; cancel/reap only owned processes, never pre-existing user instances.

## Observe the whole relevant UI

Cover main and child windows, popups, menus, sheets, modal dialogs, alerts, startup/crash-recovery and separately hosted UI. Register dialog/event observation before triggering a blocking action; use bounded out-of-process observation. On timeout enforce termination, not blind retries. See [GUI surfaces](references/gui-surfaces.md).

Act only on identified surfaces within authority; no blanket accept/dismiss. Never bypass protected authentication, consent, elevation or security UI. Do not mutate unsaved user data. Preserve evidence and continue independent work if blocked.

## Evidence

Verify actual behavior, protected user state and zero owned residuals separately. A mocked dialog, headless renderer, AX/UIA result or screenshot alone does not prove native interaction. No new full GUI/E2E gate for ordinary tickets. Stage: [quality-gate](https://github.com/rebuildup/aude-skills/blob/main/skills/quality-gate/SKILL.md); ownership: [sandbox-runtime](https://github.com/rebuildup/aude-skills/blob/main/skills/sandbox-runtime/SKILL.md). Prefer installed version-matched guidance.
