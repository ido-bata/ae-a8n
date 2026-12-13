/**
 * Execution-boundary handle for the Windows Job Object watchdog
 * (#636, debug-execution admission contract).
 *
 * `scripts/job-watchdog.ps1` is spawned detached via powershell.exe
 * BEFORE the target exists. It creates a named Job Object with
 * KILL_ON_JOB_CLOSE and no breakaway, waits for the launcher's spawn
 * record (`scripts/job-launcher.ps1` creates the target suspended),
 * assigns the still-suspended pid, confirms membership via
 * BasicProcessIdList, writes the "assigned" ready marker — which
 * releases the launcher's ResumeThread — and owns T/D measured from
 * the recorded spawn instant. No workload instruction runs before job
 * membership and the independent deadline are established.
 *
 * KILL_ON_JOB_CLOSE makes watchdog death a fail-safe: when the last
 * job handle closes, the kernel terminates every member. Descendants
 * cannot break away because the job permits no breakaway flag.
 *
 * The worker waits for the "assigned" marker and refuses the job when
 * assignment is not confirmed — containment is never assumed.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type JobWatchdog = {
  readonly pid: number | undefined;
  readonly verdictPath: string;
  readonly donePath: string;
  readonly readyPath: string;
  /** File the worker touches to request immediate job termination. */
  readonly killFilePath: string;
  readonly child: ChildProcess;
  /** Resolves true once the ready marker confirms job assignment. */
  readonly assigned: Promise<boolean>;
  readonly settle: () => void;
  /** Requests immediate termination of every job member. */
  readonly kill: () => void;
};

/** PowerShell startup + Add-Type compile can take several seconds. */
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 100;

function scriptPath(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "..", "scripts", name), // dist/admission/
    join(here, "..", "..", "scripts", name), // src/admission/
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] as string;
}

/**
 * Spawns the detached Job Object watchdog in pre-launch mode: it waits
 * for `spawnFilePath` to receive the launcher's `{pid, at}` record. The
 * caller must check `assigned` before treating the job as contained;
 * on false the launcher/target must be killed and the job refused.
 */
export function spawnJobObjectWatchdog(options: {
  /** Path the launcher writes `{pid, at}` to after suspended create. */
  readonly spawnFilePath: string;
  /** Job Object name; must match [A-Za-z0-9._-]+ (validated again in ps1). */
  readonly name: string;
  readonly tMs: number;
  readonly dMs: number;
  readonly graceMs?: number;
  readonly dir: string;
  /** Per-launch nonce echoed into the verdict; stale verdicts rejected. */
  readonly nonce?: string;
  readonly scriptPath?: string;
  readonly shellPath?: string;
  /** Override the ready-marker wait; defaults to READY_TIMEOUT_MS. */
  readonly readyTimeoutMs?: number;
}): JobWatchdog {
  const verdictPath = join(options.dir, "watchdog-verdict.json");
  const donePath = join(options.dir, "watchdog-done");
  const readyPath = join(options.dir, "job-watchdog-ready.json");
  const killFilePath = join(options.dir, "job-watchdog-kill");
  const script = options.scriptPath ?? scriptPath("job-watchdog.ps1");
  const shell =
    options.shellPath ??
    (process.platform === "win32" ? "powershell.exe" : "pwsh");

  const child = spawn(
    shell,
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "--spawn-file",
      options.spawnFilePath,
      "--name",
      options.name,
      "--t",
      String(options.tMs),
      "--d",
      String(options.dMs),
      "--grace",
      String(options.graceMs ?? 5_000),
      ...(options.nonce === undefined ? [] : ["--nonce", options.nonce]),
      "--verdict",
      verdictPath,
      "--done",
      donePath,
      "--ready",
      readyPath,
      "--kill-file",
      killFilePath,
    ],
    {
      // detached -> own process group on POSIX test hosts; on Windows
      // the watchdog is an independent process either way.
      detached: process.platform !== "win32",
      stdio: "ignore",
    },
  );
  child.unref();

  const assigned = waitForAssignment(
    readyPath,
    child,
    options.readyTimeoutMs ?? READY_TIMEOUT_MS,
  );
  return {
    pid: child.pid,
    verdictPath,
    donePath,
    readyPath,
    killFilePath,
    child,
    assigned,
    settle: () => {
      try {
        writeFileSync(donePath, new Date().toISOString());
      } catch {
        // Same semantics as watchdog.mjs: a missing marker only delays
        // the verdict; enforcement is unaffected.
      }
    },
    kill: () => {
      try {
        writeFileSync(killFilePath, new Date().toISOString());
      } catch {
        // Best effort; the watchdog's own T/D still bounds the job.
      }
    },
  };
}

/**
 * Resolves true only on an explicit "assigned" ready state. "job-created"
 * and other intermediate states keep waiting; "refused", a malformed
 * marker past the deadline, or the watchdog child's own exit resolve
 * false — containment was never established.
 */
async function waitForAssignment(
  readyPath: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let childExited = false;
  child.once("exit", () => {
    childExited = true;
  });
  for (;;) {
    if (existsSync(readyPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(readyPath, "utf8"));
        const state =
          typeof parsed === "object" && parsed !== null
            ? (parsed as Record<string, unknown>)["state"]
            : undefined;
        if (state === "assigned") {
          return true;
        }
        if (state === "refused") {
          return false;
        }
        // Intermediate states (job-created, …): keep waiting.
      } catch {
        // Partial write; retry until deadline.
      }
    }
    if (childExited || Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolvePromise) =>
      setTimeout(resolvePromise, READY_POLL_MS),
    );
  }
}
