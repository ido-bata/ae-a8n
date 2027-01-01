---
name: non-interference-execution
description: Apply the operator-environment non-interference contract to agent-managed execution — choosing, configuring, certifying or relocating execution routes (shell tools, harness internals, descendants, hooks, delegates, remote, retry, cleanup) so they cannot disturb the user's interactive session. Not a substitute for debug-execution's GUI-surface handling or for per-command approval.
---

# Non-interference Execution

Layer: **Practice**. Implements the Constitution's Operator Environment Integrity property for day-to-day execution. The invariant applies to every managed execution on a host where the operator has an interactive session; it does not wait for a GUI-debugging task to trigger it.

## The contract

- By default, managed execution must not affect the operator's focus, windows or input. This covers shell/tool calls, harness processes, descendants, hooks, delegates, remote work, retries and cleanup.
- Explicit approval may allow a named, bounded interactive effect. It does not certify the route for other actions; enforce and record the approved scope.
- A transient window flash, focus steal, unexpected activation or a post-hoc hide/restore is still a violation. "It disappeared quickly" is not a pass.
- Do not prohibit the user's own terminal use, and do not ban tools such as PowerShell or `-NoProfile` by themselves. The guarantee comes from the execution route, not from the command line.

## Certified routes, fail closed

- Before use, certify structural isolation from the operator's interactive session. A non-elevated identity alone, profile, alias, PATH shim, reminder or per-command flag does not establish isolation; a non-elevated process in that session does not qualify.
- An uncertified or unprovable route fails closed: refuse execution, or route through an already-certified equivalent. Never silently fall back to an uncertified route for convenience or "just this once".
- Keep a route ledger (registry) that records each execution path's boundary model, certification state and credential requirements. A route's admission is a declaration bound to that state; updating the route invalidates the admission until re-verified.
- Do not infer approval. Past GUI-verification consent, routine commands, or a green test run do not authorize an uncertified route. Explicit approval must name the route and scope.

## Deployment shape

- Prefer transparent relocation at the launcher/harness layer over per-command discipline: the agent should not need to remember the contract for every call.
- Separate staging from activation. Deploying configuration must not arm enforcement by itself; activation requires its own verified step, and disarm/rollback must be an explicit, auditable transition — never an automatic return to the legacy route.
- Trust boundaries must not depend on environment variables the agent or user shell can set. Policy state lives somewhere the interactive user cannot silently rewrite (OS ACLs, a dedicated identity, signed/configured markers).
- Do not ask for human approval per ordinary command, and do not run heavy verification per command either. Certification happens once per route change; steady-state execution rides the certified path.

## Evidence and tracking

- Track "the rule exists" and "this environment is certified" as separate states. Publishing this contract does not certify any machine; record environment certification evidence (route, boundary tests, verdict, date) in the environment's own repository.
- When interference is observed or suspected, stop that route, preserve evidence, and classify it as a boundary failure — do not paper over it with post-hoc window management.
- Platform-specific certification and provisioning belong to the environment repositories that own the machine (OS setup, dotfiles, agent harness). This Skill defines the contract; it does not duplicate a launcher.

## Relationship to the debugging skill

[debug-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md) covers choosing a non-intrusive path **for a debugging/verification task** and operating real GUI surfaces safely. This Skill covers the always-on non-interference obligation for **all** managed execution, including routes that have nothing to do with debugging. When both apply, satisfy both: the route must be certified, and GUI work must still follow the [debug-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md) surface rules.

Optional peer guidance: GUI surfaces -> [debug-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md); worker isolation -> [sandbox-runtime](https://github.com/rebuildup/aude-skills/blob/main/skills/sandbox-runtime/SKILL.md); host selection -> [execution placement](https://github.com/rebuildup/aude-skills/blob/main/organization/execution-placement.md); interruption -> [agent-recovery](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-recovery/SKILL.md). Follow applicable canonical guidance via these links, preferring a version-matched installed copy when available; no peer is a mandatory dependency.
