/**
 * Owned-instance watchdog for the in-AE receiver route (Issue #744).
 *
 * `open -n` starts the dedicated After Effects instance outside this
 * process's child list, so nothing in the caller reaps it if the caller
 * dies mid-launch or mid-session. The watchdog is a detached Node helper
 * that outlives the caller and reclaims the owned pid when the owner is
 * gone — the same SIGTERM → grace → SIGKILL shape as
 * `terminateOwnedReceiverInstance`.
 *
 * It exits on its own as soon as the owned pid disappears (normal
 * `close()`/`disconnect()` reclamation), so no disarm handshake is
 * needed. An absolute deadline is the backstop for pid reuse: if the
 * owner pid was recycled by an unrelated long-lived process, the
 * watchdog still stops watching after `deadlineMs`.
 *
 * The same file is the watchdog program: when invoked as
 * `node owned-watchdog.js --watchdog <ownedPid> <ownerPid> <deadlineEpochMs>`
 * it runs the watch loop instead of exporting the library.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const POLL_MS = 500;
const TERM_GRACE_MS = 8_000;
const KILL_WAIT_MS = 8_000;

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export type OwnedWatchdog = {
  /** The detached helper's pid, when the spawn succeeded. */
  readonly pid: number | undefined;
};

export type StartOwnedWatchdogOptions = {
  /** Census-attributed pid of the owned After Effects instance. */
  readonly ownedPid: number;
  /** pid whose death means the owner is gone (the caller's `process.pid`). */
  readonly ownerPid: number;
  /** Backstop: stop watching and reclaim after this many ms. */
  readonly deadlineMs?: number;
  readonly platform?: NodeJS.Platform;
  /** Test seam: replaces the detached helper spawn. */
  readonly spawnWatchdog?: (
    script: string,
    args: readonly string[],
  ) => ChildProcess | undefined;
  readonly now?: () => number;
};

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Verifies the pid still belongs to an After Effects process before
 * signalling it — pid reuse inside the watch window must never turn the
 * watchdog into a killer of an unrelated process.
 */
function isAfterEffectsPid(pid: number): boolean {
  try {
    const comm = execFileSync("/bin/ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return comm.includes("After Effects");
  } catch {
    return false;
  }
}

function terminate(pid: number): void {
  if (!isAfterEffectsPid(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const termDeadline = Date.now() + TERM_GRACE_MS;
  while (Date.now() < termDeadline && pidAlive(pid)) {
    sleepSync(100);
  }
  if (!pidAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  const killDeadline = Date.now() + KILL_WAIT_MS;
  while (Date.now() < killDeadline && pidAlive(pid)) {
    sleepSync(100);
  }
}

/** Watch loop run inside the detached helper process. */
function runWatchdog(ownedPid: number, ownerPid: number, deadlineEpochMs: number): void {
  for (;;) {
    if (!pidAlive(ownedPid)) return;
    if (Date.now() >= deadlineEpochMs || !pidAlive(ownerPid)) {
      terminate(ownedPid);
      return;
    }
    sleepSync(POLL_MS);
  }
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  process.argv[2] === "--watchdog" &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (invokedAsScript) {
  const ownedPid = Number(process.argv[3]);
  const ownerPid = Number(process.argv[4]);
  const deadlineEpochMs = Number(process.argv[5]);
  if (
    !Number.isInteger(ownedPid) ||
    ownedPid <= 0 ||
    !Number.isInteger(ownerPid) ||
    ownerPid <= 0 ||
    !Number.isFinite(deadlineEpochMs)
  ) {
    process.exit(2);
  }
  runWatchdog(ownedPid, ownerPid, deadlineEpochMs);
  process.exit(0);
}

/**
 * Spawns the detached watchdog for an owned instance. Best-effort: a
 * spawn failure is reported through `pid === undefined`, never thrown —
 * the transport's own close path still reclaims the instance.
 */
export function startOwnedInstanceWatchdog(
  options: StartOwnedWatchdogOptions,
): OwnedWatchdog {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { pid: undefined };
  }
  const deadlineMs = options.deadlineMs ?? 6 * 60 * 60 * 1000;
  const deadlineEpochMs = (options.now ?? Date.now)() + deadlineMs;
  const script = fileURLToPath(import.meta.url);
  const args = [
    "--watchdog",
    String(options.ownedPid),
    String(options.ownerPid),
    String(Math.floor(deadlineEpochMs)),
  ];
  const spawnWatchdog =
    options.spawnWatchdog ??
    ((s: string, a: readonly string[]) => {
      const child = spawn(process.execPath, [s, ...a], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return child;
    });
  try {
    const child = spawnWatchdog(script, args);
    return { pid: child?.pid };
  } catch {
    return { pid: undefined };
  }
}
