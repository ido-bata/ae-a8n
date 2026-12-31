/**
 * Owned dedicated After Effects instance for the in-AE receiver route
 * (Issue #742).
 *
 * The attached receiver never starts or owns a host: it binds to an
 * After Effects that was already running. B2 acceptance (#730) needs the
 * opposite — a host this session started, that only this session may
 * stop. On macOS `open -n` really does start a second instance of the
 * same bundle (verified on AE 26.5.3), and `open --env` hands the new
 * process an environment, so the instance's A8NReceiver plug-in can be
 * pointed at a private channel root (`AE_A8N_RECEIVER_CHANNEL`) and never
 * contend with the plug-in inside the user's own After Effects.
 *
 * Ownership proof is the same census-diff rule the script-invocation
 * transport uses: the process list is sampled before `open` and again
 * until exactly one new After Effects process — same executable, same
 * user — appears. That pid, not the `open` child, is the owned host.
 */

import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import {
  macAppBundle,
  resolveInstall,
  type AfterEffectsInstall,
} from "../hosts/install-path.js";
import {
  psProcesses,
  windowsProcessesAsync,
  windowsSameInstall,
  type HostProcess,
} from "../hosts/host-processes.js";
import { readGuiSession, startInSession, type MacSession } from "../runtime/mac-session.js";
import type { OwnedProcess } from "../transport.js";
import {
  JOB_HOLDER_ENV_CHANNEL_DIR,
  JOB_HOLDER_ENV_EXE,
  JOB_HOLDER_ERROR_PREFIX,
  JOB_HOLDER_PID_PREFIX,
  windowsJobHolderEncodedCommand,
} from "./job-holder.js";

/** Environment variable the A8NReceiver plug-in reads for its channel root. */
export const RECEIVER_CHANNEL_ENV = "AE_A8N_RECEIVER_CHANNEL";

export type OwnedReceiverInstance = OwnedProcess & {
  /**
   * The launch target: the `.app` bundle `open -n` was asked to start
   * on macOS, the `AfterFX.exe` path on Windows.
   */
  readonly bundle: string;
};

/**
 * The handle a Windows job-holder spawn gives the launcher (#730):
 * the holder's pid report plus a kill that closes the job — job close
 * is what reaps the whole owned tree.
 */
export type OwnedJobHolder = {
  /** Resolves with the AfterFX.exe pid once the holder reports it. */
  readonly pid: Promise<number>;
  /** Kill the holder process; its exit closes the job object. */
  kill(): void;
};

export type LaunchOwnedReceiverInstanceOptions = {
  /** Private channel root the instance's plug-in must use. */
  readonly channelDir: string;
  /** After Effects install override (test seam / unusual installs). */
  readonly installDir?: string;
  readonly platform?: NodeJS.Platform;
  /** The GUI session the instance is started into. Defaults to this user's Aqua session. */
  readonly session?: MacSession | null;
  /** Process census. Defaults to `ps`. */
  readonly processes?: () => readonly HostProcess[];
  /** `open` launcher. Defaults to `startInSession` in the target session. */
  readonly launchOpen?: (
    bundle: string,
    env: readonly string[],
  ) => ChildProcess | void;
  /**
   * Windows job-holder spawn (test seam, #730). Defaults to the
   * PowerShell `-EncodedCommand` helper in `job-holder.ts`.
   */
  readonly spawnJobHolder?: (
    executable: string,
    channelDir: string,
  ) => OwnedJobHolder;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the new process to appear in the census. */
  readonly spawnTimeoutMs?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * `open` arguments for the owned instance. Two startup suppressions ride
 * `--args` so they reach the app's argv (#744, verified on AE 26.5.3):
 *
 * - `-noerr` suppresses After Effects' own startup error UI — the
 *   crash-repair modal that otherwise blocks an unclean-exit relaunch
 *   before the plug-in loads.
 * - `-ApplePersistenceIgnoreState YES` is an NSUserDefaults argument-domain
 *   key that disables macOS state restoration — without it, a crashed
 *   instance's next launch raises the AppKit "reopen windows?" Resume
 *   dialog, which `-noerr` does not cover.
 *
 * The owned instance is unattended and always starts a fresh untitled
 * project, so neither suppression loses anything the caller needs.
 */
export function ownedInstanceOpenArgs(
  bundle: string,
  env: readonly string[],
): string[] {
  return [
    "-n",
    "-g",
    "--env",
    ...env,
    bundle,
    "--args",
    "-noerr",
    "-ApplePersistenceIgnoreState",
    "YES",
  ];
}

function uidOf(_platform: NodeJS.Platform): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

/**
 * Starts a dedicated After Effects instance for the receiver route and
 * returns the census-attributed process. The caller passes the same
 * `channelDir` to `InAeReceiverTransport({ channelDir, ownedInstance })`;
 * this function does not prepare the channel — `transport.launch()` does.
 */
export async function launchOwnedReceiverInstance(
  options: LaunchOwnedReceiverInstanceOptions,
): Promise<OwnedReceiverInstance> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") {
    throw new Error(
      `owned receiver instances are only implemented on macOS (open -n) ` +
        `and Windows (Job Object); platform is ${platform}`,
    );
  }
  const install = resolveInstall(platform, {
    ...(options.installDir === undefined ? {} : { installDir: options.installDir }),
  });
  if (platform === "win32") {
    return launchWindowsOwnedReceiverInstance(options, install);
  }
  const bundle = macAppBundle(install.executable);
  if (bundle === null) {
    throw new Error(
      `the After Effects install at ${install.executable} is not inside an .app bundle`,
    );
  }
  const session =
    options.session !== undefined
      ? options.session
      : readGuiSession(uidOf(platform));
  if (session === null || session === undefined) {
    throw new Error(
      "no GUI session for this user — a dedicated After Effects instance " +
        "cannot be started without one",
    );
  }
  const processes = options.processes ?? psProcesses;
  const sleep = options.sleep ?? defaultSleep;
  const spawnTimeoutMs = options.spawnTimeoutMs ?? 60_000;
  const uid = uidOf(platform);

  const before = new Set(
    processes()
      .filter((p) => p.executable === install.executable && (p.uid === undefined || p.uid === uid))
      .map((p) => p.pid),
  );

  const env = [`${RECEIVER_CHANNEL_ENV}=${options.channelDir}`];
  const launchOpen =
    options.launchOpen ??
    ((b: string, e: readonly string[]) => {
      startInSession(session, "open", ownedInstanceOpenArgs(b, e));
    });
  launchOpen(bundle, env);

  const deadline = (options.now ?? Date.now)() + spawnTimeoutMs;
  for (;;) {
    const fresh = processes().find(
      (p) =>
        p.executable === install.executable &&
        (p.uid === undefined || p.uid === uid) &&
        !before.has(p.pid),
    );
    if (fresh !== undefined) {
      return {
        pid: fresh.pid,
        startedAt: fresh.startedAt,
        executable: fresh.executable,
        bundle,
      };
    }
    if ((options.now ?? Date.now)() >= deadline) {
      throw new Error(
        `open -n ${bundle} produced no new After Effects process within ` +
          `${spawnTimeoutMs}ms — the dedicated instance was not started`,
      );
    }
    await sleep(250);
  }
}

/**
 * Spawns the PowerShell job holder (#730). The holder creates the Job
 * Object, starts AfterFX.exe suspended inside it, and reports the pid
 * on stdout; it then waits on the process handle, holding the job's
 * only handle until AE exits — job close, never a bare pid kill, is
 * what reaps the whole tree.
 */
function spawnWindowsJobHolder(executable: string, channelDir: string): OwnedJobHolder {
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      windowsJobHolderEncodedCommand(),
    ],
    {
      env: {
        ...process.env,
        [JOB_HOLDER_ENV_EXE]: executable,
        [JOB_HOLDER_ENV_CHANNEL_DIR]: channelDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let buffered = "";
  let report: ((pid: number) => void) | null = null;
  let fail: ((error: Error) => void) | null = null;
  const pidPromise = new Promise<number>((resolve, reject) => {
    report = resolve;
    fail = reject;
  });
  // The race below always subscribes; this guards the kill-on-timeout
  // path where the holder's late exit would otherwise be unhandled.
  pidPromise.catch(() => {});
  const settle = (error: Error) => {
    const f = fail;
    report = null;
    fail = null;
    f?.(error);
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const nl = buffered.indexOf("\n");
      if (nl < 0) return;
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (line.startsWith(JOB_HOLDER_PID_PREFIX)) {
        const pid = Number(line.slice(JOB_HOLDER_PID_PREFIX.length));
        const r = report;
        report = null;
        fail = null;
        if (Number.isInteger(pid) && pid > 0) r?.(pid);
        else settle(new Error(`job holder reported an invalid pid: ${line}`));
      } else if (line.startsWith(JOB_HOLDER_ERROR_PREFIX)) {
        settle(
          new Error(
            `the Windows job holder failed: ${line.slice(JOB_HOLDER_ERROR_PREFIX.length)}`,
          ),
        );
      }
    }
  });
  child.on("error", (error) => settle(error));
  child.on("exit", (code) => {
    if (code !== 0) {
      settle(new Error(`the Windows job holder exited with code ${code ?? "signal"}`));
    }
  });
  return {
    pid: pidPromise,
    kill: () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    },
  };
}

/**
 * Windows owned instance (#730): AfterFX.exe started suspended inside
 * a kill-on-close Job Object by the PowerShell holder. The holder's
 * `A8N_PID` report is the spawn proof — unlike the macOS census diff
 * there is no ambiguity about WHICH new process is ours, because the
 * pid came from `CreateProcessW` itself. The census pass that follows
 * only enriches the attribution (start time, kernel identity) and
 * confirms the process is visible to this user before we bind.
 */
async function launchWindowsOwnedReceiverInstance(
  options: LaunchOwnedReceiverInstanceOptions,
  install: AfterEffectsInstall,
): Promise<OwnedReceiverInstance> {
  const spawnJobHolder = options.spawnJobHolder ?? spawnWindowsJobHolder;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const spawnTimeoutMs = options.spawnTimeoutMs ?? 60_000;
  const census = async (): Promise<readonly HostProcess[]> =>
    options.processes !== undefined ? options.processes() : windowsProcessesAsync();

  const holder = spawnJobHolder(install.executable, options.channelDir);
  let reportedPid: number;
  let timer: NodeJS.Timeout | undefined;
  try {
    reportedPid = await Promise.race([
      holder.pid,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `the Windows job holder reported no AfterFX.exe pid within ` +
                `${spawnTimeoutMs}ms — the owned instance was not started`,
            ),
          );
        }, spawnTimeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    // Killing the holder closes the job: an AfterFX.exe created but
    // never attributed is reclaimed by the same path as a session end.
    holder.kill();
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const confirmDeadline = now() + Math.min(spawnTimeoutMs, 15_000);
  for (;;) {
    const found = (await census()).find((p) => p.pid === reportedPid);
    if (found !== undefined) {
      if (windowsSameInstall(found.executable, install.executable) === false) {
        holder.kill();
        throw new Error(
          `the job holder reported pid ${reportedPid} but the census shows ` +
            `a different install's image (${found.executable})`,
        );
      }
      return {
        pid: found.pid,
        startedAt: found.startedAt,
        ...(found.identity === undefined ? {} : { identity: found.identity }),
        executable:
          found.executable === "" ? install.executable : found.executable,
        bundle: install.executable,
      };
    }
    if (now() >= confirmDeadline) {
      holder.kill();
      throw new Error(
        `the job holder reported AfterFX.exe pid ${reportedPid} but it ` +
          `never appeared in the process census — refusing to attribute ` +
          `an invisible process`,
      );
    }
    await sleep(250);
  }
}

/** A private channel root for an owned instance under the user's ae-a8n dir. */
export function ownedReceiverChannelDir(): string {
  return join(
    homedir(),
    ".ae-a8n",
    "receiver-owned",
    randomBytes(8).toString("hex"),
  );
}

export type TerminateOwnedReceiverInstanceOptions = {
  readonly platform?: NodeJS.Platform;
  readonly processes?: () => readonly HostProcess[];
  readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Grace between SIGTERM and SIGKILL. */
  readonly termGraceMs?: number;
  /** How long to wait for the process to disappear after SIGKILL. */
  readonly killTimeoutMs?: number;
  /**
   * The identity the pid was attributed with (#748). When given, a
   * process is "ours" only while pid + start time + executable all
   * match — a recycled pid is reported gone, never signalled.
   * `identity` (Windows kernel creation time, unix epoch µs) is an
   * exact-match upgrade over the startedAt tolerance when present.
   */
  readonly expected?: {
    readonly startedAt?: number;
    readonly executable?: string;
    readonly identity?: string;
  };
};

export type TerminateOwnedReceiverInstanceResult = {
  readonly pid: number;
  readonly outcome: "already-gone" | "terminated" | "killed" | "still-running";
};

/**
 * Stops a process this session owns. SIGTERM first, a bounded grace, then
 * SIGKILL — the same shape as the script-invocation quit wait, minus the
 * GUI blocker dance (an owned one-shot has no unsaved work to protect:
 * the caller chose termination). Returns the observed outcome; it never
 * throws for a process that is simply gone.
 */
export async function terminateOwnedReceiverInstance(
  pid: number,
  options: TerminateOwnedReceiverInstanceOptions = {},
): Promise<TerminateOwnedReceiverInstanceResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return terminateWindowsOwnedReceiverInstance(pid, options);
  }
  if (platform !== "darwin") {
    throw new Error(
      `owned receiver instance termination is only implemented on macOS ` +
        `and Windows; platform is ${platform}`,
    );
  }
  const processes = options.processes ?? psProcesses;
  const signal = options.signal ?? ((p: number, s: NodeJS.Signals) => process.kill(p, s));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const termGraceMs = options.termGraceMs ?? 8_000;
  const killTimeoutMs = options.killTimeoutMs ?? 8_000;

  // #748: "alive" means the SAME process — pid reuse inside the grace
  // windows must report the original as gone, never signal the
  // recycler. Start times are compared at `ps` whole-second precision.
  const alive = () => {
    const found = processes().find((p) => p.pid === pid);
    if (found === undefined) return false;
    const expected = options.expected;
    if (expected === undefined) return true;
    if (
      expected.startedAt !== undefined &&
      Math.abs(found.startedAt - expected.startedAt) > 1_000
    ) {
      return false;
    }
    if (
      expected.executable !== undefined &&
      found.executable !== expected.executable
    ) {
      return false;
    }
    return true;
  };
  if (!alive()) {
    return { pid, outcome: "already-gone" };
  }
  try {
    signal(pid, "SIGTERM");
  } catch {
    return alive() ? { pid, outcome: "still-running" } : { pid, outcome: "terminated" };
  }
  const termDeadline = now() + termGraceMs;
  while (now() < termDeadline) {
    if (!alive()) return { pid, outcome: "terminated" };
    await sleep(200);
  }
  if (!alive()) return { pid, outcome: "terminated" };
  try {
    signal(pid, "SIGKILL");
  } catch {
    /* fall through to the wait */
  }
  const killDeadline = now() + killTimeoutMs;
  while (now() < killDeadline) {
    if (!alive()) return { pid, outcome: "killed" };
    await sleep(200);
  }
  return { pid, outcome: "still-running" };
}

/**
 * Windows owned-instance termination (#730). There is no graceful
 * signal equivalent to SIGTERM — `process.kill` on win32 is
 * TerminateProcess — so the contract is a single hard kill of the
 * MAIN pid, then the Job Object does the rest: the holder's wait on
 * that process returns, the holder exits, its job handle — the last
 * one — closes, and `KILL_ON_JOB_CLOSE` terminates every child the
 * owned instance spawned. Terminating the holder instead would skip
 * the census identity proof entirely, so the main pid stays the
 * signal target and the job stays the tree guarantee.
 *
 * Identity is stricter than the macOS path: when `expected.identity`
 * (kernel creation time, unix epoch µs) is known, a census entry must
 * match it exactly — pid reuse can never satisfy that. Without it the
 * check degrades to the startedAt/executable evidence the macOS route
 * uses.
 */
async function terminateWindowsOwnedReceiverInstance(
  pid: number,
  options: TerminateOwnedReceiverInstanceOptions,
): Promise<TerminateOwnedReceiverInstanceResult> {
  const signal =
    options.signal ?? ((p: number, s: NodeJS.Signals) => process.kill(p, s));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const killTimeoutMs = options.killTimeoutMs ?? 8_000;
  const expected = options.expected;

  // The transport's `processes` seam may be its stale-cache census
  // reader (#761), which throws on win32 without a fresh observation.
  // A throwing census falls back to a fresh async observation —
  // termination must judge the real process table, never a cache.
  const census = async (): Promise<readonly HostProcess[]> => {
    if (options.processes !== undefined) {
      try {
        return options.processes();
      } catch {
        /* stale win32 cache — take a fresh observation below */
      }
    }
    return windowsProcessesAsync();
  };

  const alive = async (): Promise<boolean> => {
    const found = (await census()).find((p) => p.pid === pid);
    if (found === undefined) return false;
    if (expected === undefined) return true;
    if (expected.identity !== undefined) {
      return (
        found.identity !== undefined && found.identity === expected.identity
      );
    }
    if (
      expected.startedAt !== undefined &&
      Math.abs(found.startedAt - expected.startedAt) > 1_000
    ) {
      return false;
    }
    if (expected.executable !== undefined && expected.executable !== "") {
      return windowsSameInstall(found.executable, expected.executable) !== false;
    }
    return true;
  };

  if (!(await alive())) {
    return { pid, outcome: "already-gone" };
  }
  try {
    signal(pid, "SIGKILL");
  } catch {
    return (await alive())
      ? { pid, outcome: "still-running" }
      : { pid, outcome: "terminated" };
  }
  const killDeadline = now() + killTimeoutMs;
  while (now() < killDeadline) {
    if (!(await alive())) return { pid, outcome: "killed" };
    await sleep(200);
  }
  return (await alive())
    ? { pid, outcome: "still-running" }
    : { pid, outcome: "killed" };
}
