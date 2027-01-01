# Debug route hard timeout

The entrypoint (existing project runner/task, not necessarily a new tool) MUST guarantee termination of all owned processes within the final deadline for every admitted execution. This is a safety admission invariant, not a test success-rate target or a release-only check.

## Contract

- Before launch: resolve target host/session, immutable artifact identity, task ownership/lease, monotonic execution deadline T and finite final deadline D (T ≤ D), containment and independent deadline enforcer, action allowlist, project-local .tmp output, expected postcondition and evidence. Missing or unqualified configuration => BLOCKED before launch. No unbounded extension.
- Contain before target code executes. Enforcer must be independent of the app, automation calls and initiating agent; remote disconnection or controller death must not cancel the target-side deadline. Prevent escape or reject the route. Include subprocesses, detached helpers, debug servers and automation daemons. Do not attach to a user instance if owned resources cannot be separately contained. Preserve unrelated processes.
- On success, error, cancel, timeout, hang, modal, crash or controller loss: bounded graceful close/evidence collection if possible; at T force termination without waiting for the application or logs. Independently verify the owned population is zero by D; release leases only after reconciliation. Final enforcer releases its own run resources. No kill-by-name or stale PID.
- TIMEOUT_TERMINATED requires independently observed zero residual processes/windows and no owned port or lease remaining. Record timeout as failed behavior separately. Timeout exception, stopped waiting, kill request, return code, or future cleanup is not termination.
- If the deadline is missed or residual status is unknown, record a hard safety violation (CLEANUP_PENDING if unreachable), quarantine route and prohibit retry/admission until reconciled and requalified. No normal run can end in CLEANUP_PENDING. Host/kernel failures, uninterruptible kernel waits and physical host loss cannot be solved by software; exclude known unsupported conditions before launch and never label unknown outcomes as success.

## Platform mechanisms (qualification required)

| Host | Preferred containment / deadline implementation | Closure evidence |
| --- | --- | --- |
| Windows | [Job Object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects); assign before execution, prevent breakaway/handle leaks, KILL_ON_JOB_CLOSE plus independent monotonic timer and TerminateJobObject | query active job process count zero; reconcile owned windows/ports |
| Linux / WSL | [cgroup v2](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html), dedicated delegated cgroup or verified systemd unit, deny migration/escape, independent deadline and cgroup.kill | cgroup.events populated=0, reconcile owned resources |
| macOS | qualified isolated execution or independent supervisor with enforceable non-escape boundary; process group alone is insufficient for setsid, launchd/XPC or detached helpers | actual closure of all admitted members; if escape cannot be prevented, BLOCKED |

Do not assume that the OS mechanism, a shell timeout, process tree snapshot or a library's per-call timeout alone meets the contract. Do not install a privileged service or create an isolated session merely to evade the approval boundary.

## macOS admission

macOS does not provide a general unprivileged Job Object/cgroup equivalent. A process group, launchd label, PID inventory or timeout wrapper alone cannot contain arbitrary native GUI descendants. Do not certify such a route from a finite smoke run.

For an existing isolated macOS executor, a task-owned VM is a candidate for headless or isolated app verification: provision the guest before launch, prohibit host helper spawning and uncontrolled host-side writes, enforce the deadline independently on the host, and require actual VM shutdown plus zero owned host helper/resource membership by D. A guest result does not certify interaction with the user's native desktop. For host-native GUI, admit only an existing route with an enforceable, explicitly bounded set of launch APIs, helpers and privileges that prevents untracked descendants (including launchd/XPC); absent this capability, mark that route BLOCKED while continuing qualified headless or isolated work. Never weaken the termination invariant to make a host-native route available.

## Qualification and adoption

Keep a machine-readable project route record: platform/backend version, entrypoint, target identity, allowed capabilities, containment, T/D, ownership and output roots, cleanup and result semantics, evidence and stage. The record is not enforcement: use the actual execution boundary, deny unknown commands and bypass routes, and demonstrate the protection before enabling.

Fault-inject an infinite loop, ignored graceful exit, blocked modal, descendant/detached helper, controller death, remote disconnect and stalled evidence capture; use fixtures without real input. Verify elapsed monotonic deadline, actual zero membership, protected unrelated process survival and no residual window/port/lease. One miss or unobservable closure fails qualification. Test PID reuse, setup failure before launch and repeated runs. Check enforced non-escape in addition to finite trial results. Every applicable OS/backend combination must qualify independently; unknown/NOT_RUN stays disabled. Record actual evidence without claiming mathematical certainty from samples.

This safety admission applies whenever a debug route is executed, irrespective of verification stage. It does not require routine tickets to run full GUI verification.
