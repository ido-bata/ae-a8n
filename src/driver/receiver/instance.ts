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
import { HostUnavailableError } from "../core.js";
import type { OwnedProcess } from "../transport.js";
import {
  JOB_CONTROL_ENV_BIRTH,
  JOB_CONTROL_ENV_NAME,
  JOB_CONTROL_ENV_PID,
  JOB_CONTROL_OUTCOME_PREFIX,
  JOB_HOLDER_BIRTH_PREFIX,
  JOB_HOLDER_ENV_CHANNEL_DIR,
  JOB_HOLDER_ENV_EXE,
  JOB_HOLDER_ERROR_PREFIX,
  JOB_HOLDER_JOB_PREFIX,
  JOB_HOLDER_PID_PREFIX,
  windowsJobControlEncodedCommand,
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
 * What the Windows job holder proves at birth (#730): the AfterFX.exe
 * pid from `CreateProcessW`, the kernel creation FILETIME, and the
 * named Job Object the process was born into. All three together —
 * never a bare pid — are the ownership evidence later reclaims bind.
 */
export type OwnedJobReport = {
  readonly pid: number;
  /** Win32 FILETIME creation stamp (100 ns since 1601) as decimal text. */
  readonly birthFileTime?: string;
  /** Named Job Object (`A8NJob-<guid>`) the process was born into. */
  readonly jobName?: string;
};

/**
 * The handle a Windows job-holder spawn gives the launcher (#730):
 * the holder's birth report plus a kill that closes the job — job
 * close is what reaps the whole owned tree.
 */
export type OwnedJobHolder = {
  /** Resolves with the birth report once the holder prints it. */
  readonly report: Promise<OwnedJobReport>;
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
  let report: ((r: OwnedJobReport) => void) | null = null;
  let fail: ((error: Error) => void) | null = null;
  const reportPromise = new Promise<OwnedJobReport>((resolve, reject) => {
    report = resolve;
    fail = reject;
  });
  // The race below always subscribes; this guards the kill-on-timeout
  // path where the holder's late exit would otherwise be unhandled.
  reportPromise.catch(() => {});
  const settle = (error: Error) => {
    const f = fail;
    report = null;
    fail = null;
    f?.(error);
  };
  // The birth report is complete only when pid + job name + birth
  // FILETIME have all arrived — a partial report is never authority.
  let seenPid = 0;
  let seenJob: string | undefined;
  let seenBirth: string | undefined;
  const maybeResolve = () => {
    if (report === null || seenPid <= 0 || seenJob === undefined) return;
    const r = report;
    report = null;
    fail = null;
    r({
      pid: seenPid,
      ...(seenBirth === undefined ? {} : { birthFileTime: seenBirth }),
      jobName: seenJob,
    });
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
        if (Number.isInteger(pid) && pid > 0) seenPid = pid;
        else settle(new Error(`job holder reported an invalid pid: ${line}`));
      } else if (line.startsWith(JOB_HOLDER_JOB_PREFIX)) {
        seenJob = line.slice(JOB_HOLDER_JOB_PREFIX.length);
      } else if (line.startsWith(JOB_HOLDER_BIRTH_PREFIX)) {
        seenBirth = line.slice(JOB_HOLDER_BIRTH_PREFIX.length);
      } else if (line.startsWith(JOB_HOLDER_ERROR_PREFIX)) {
        settle(
          new Error(
            `the Windows job holder failed: ${line.slice(JOB_HOLDER_ERROR_PREFIX.length)}`,
          ),
        );
      }
      maybeResolve();
    }
  });
  child.on("error", (error) => settle(error));
  child.on("exit", (code) => {
    // A holder that exits before completing the birth report failed —
    // even on code 0 the report was never proven.
    settle(new Error(`the Windows job holder exited with code ${code ?? "signal"} before reporting`));
  });
  return {
    report: reportPromise,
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

  // Same-install exclusivity BEFORE the spawn (#730 audit): AfterFX.exe
  // is single-instance per install — if this install already runs, a
  // second launch would hand off to the user's instance and the "owned"
  // process would never exist. Refusing here is the zero-spawn
  // guarantee: no holder, no job, no process is created. Candidates
  // are scoped exactly like the attach census — undecidable paths are
  // candidates, never ignored.
  const existing = await census();
  const conflicting = existing.find(
    (p) =>
      windowsSameInstall(p.executable, install.executable) !== false,
  );
  if (conflicting !== undefined) {
    throw new HostUnavailableError(
      `an After Effects process from this install is already running ` +
        `(pid ${conflicting.pid}) — the owned instance cannot start a ` +
        `second instance of the same install; close it or use the ` +
        `attached route`,
    );
  }

  const holder = spawnJobHolder(install.executable, options.channelDir);
  let report: OwnedJobReport;
  let timer: NodeJS.Timeout | undefined;
  try {
    report = await Promise.race([
      holder.report,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `the Windows job holder reported no birth report within ` +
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
  const reportedPid = report.pid;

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
      // Birth-identity binding: when the holder printed the kernel
      // creation FILETIME and the census carries the same clock's unix
      // µs identity, they must agree exactly — a recycled pid can never
      // satisfy both. A census row without identity degrades to the
      // pid+install evidence (same as before); identity mismatch is a
      // hard refusal, never a fallback.
      if (
        report.birthFileTime !== undefined &&
        found.identity !== undefined
      ) {
        const expectedIdentity = windowsFileTimeToUnixUs(report.birthFileTime);
        if (expectedIdentity === null || found.identity !== expectedIdentity) {
          holder.kill();
          throw new Error(
            `the job holder's birth identity does not match the census ` +
              `identity for pid ${reportedPid} — the pid was recycled ` +
              `between birth and census; refusing to attribute`,
          );
        }
      }
      return {
        pid: found.pid,
        startedAt: found.startedAt,
        ...(found.identity === undefined ? {} : { identity: found.identity }),
        executable:
          found.executable === "" ? install.executable : found.executable,
        bundle: install.executable,
        ...(report.jobName === undefined ? {} : { jobName: report.jobName }),
        ...(report.birthFileTime === undefined
          ? {}
          : { jobBirthFileTime: report.birthFileTime }),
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

/**
 * Win32 FILETIME (100 ns since 1601-01-01) → the census's unix-epoch
 * microseconds identity string. FILETIME values exceed 2^53, so the
 * conversion is BigInt-exact; null means the stamp was not a number.
 */
function windowsFileTimeToUnixUs(fileTime: string): string | null {
  if (!/^\d{1,20}$/.test(fileTime)) return null;
  const us =
    (BigInt(fileTime) - 116_444_736_000_000_000n) / 10n;
  if (us < 0n) return null;
  return us.toString();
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
    /**
     * Windows job-object evidence (#730): when the owned process was
     * born into a named Job Object, reclaim opens THAT job and
     * terminates it — the kill is atomic across the whole tree and the
     * target is a kernel object, never a bare pid that could recycle.
     */
    readonly jobName?: string;
    readonly jobBirthFileTime?: string;
  };
  /**
   * Test seam for the job-control helper (#730). The default spawns the
   * PowerShell `windowsJobControlEncodedCommand` one-shot; tests inject
   * a stub to prove the binding without a real job object.
   */
  readonly jobCtl?: (request: {
    readonly jobName: string;
    readonly pid: number;
    readonly birthFileTime?: string;
  }) => Promise<JobControlOutcome>;
};

/** Outcome vocabulary of the Windows job-control helper. */
export type JobControlOutcome =
  | "already-gone"
  | "terminated"
  | "still-running"
  | "identity-lost"
  | `error:${string}`;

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
 * The default job-control channel (#730): one `powershell.exe
 * -EncodedCommand` invocation that opens the named job, re-verifies a
 * member's birth FILETIME, then `TerminateJobObject`s. The helper is a
 * fixed script — the job name/pid/birth ride its environment, so no
 * caller-controlled text ever reaches the command line.
 */
async function defaultWindowsJobCtl(request: {
  readonly jobName: string;
  readonly pid: number;
  readonly birthFileTime?: string;
}): Promise<JobControlOutcome> {
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", windowsJobControlEncodedCommand()],
    {
      env: {
        ...process.env,
        [JOB_CONTROL_ENV_NAME]: request.jobName,
        [JOB_CONTROL_ENV_PID]: String(request.pid),
        [JOB_CONTROL_ENV_BIRTH]: request.birthFileTime ?? "",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let buffered = "";
  const outcome = await new Promise<JobControlOutcome>((resolve) => {
    const finish = (value: JobControlOutcome) => resolve(value);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffered += chunk;
      for (;;) {
        const nl = buffered.indexOf("\n");
        if (nl < 0) return;
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (line.startsWith(JOB_CONTROL_OUTCOME_PREFIX)) {
          const value = line.slice(JOB_CONTROL_OUTCOME_PREFIX.length);
          if (
            value === "already-gone" ||
            value === "terminated" ||
            value === "still-running" ||
            value === "identity-lost" ||
            value.startsWith("error:")
          ) {
            finish(value as JobControlOutcome);
          } else {
            finish(`error:unrecognized job-control outcome ${JSON.stringify(value)}`);
          }
        }
      }
    });
    child.on("error", (error) => finish(`error:${error.message}`));
    child.on("exit", () => {
      // No outcome line means the helper never answered — refuse to
      // guess; the caller treats this as an unproven reclaim.
      finish(`error:job-control helper exited without an outcome`);
    });
  });
  return outcome;
}

/**
 * Windows owned-instance termination (#730). When the birth report
 * named a Job Object, reclaim binds that kernel object — see the
 * job-object branch inside. Otherwise (proofs that predate job
 * evidence) there is no graceful signal equivalent to SIGTERM —
 * `process.kill` on win32 is TerminateProcess — so the contract is a
 * single hard kill of the MAIN pid, then the Job Object does the rest:
 * the holder's wait on that process returns, the holder exits, its job
 * handle — the last one — closes, and `KILL_ON_JOB_CLOSE` terminates
 * every child the owned instance spawned. Terminating the holder
 * instead would skip the census identity proof entirely, so the main
 * pid stays the signal target and the job stays the tree guarantee.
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

  // Job-object reclaim (#730): when the birth report named the job the
  // owned process was born into, termination binds THAT kernel object —
  // `TerminateJobObject` is atomic across the whole tree and the member
  // identity check inside the helper refuses a recycled pid. The bare
  // `signal(pid)` path below remains only for proofs that predate job
  // evidence.
  if (expected?.jobName !== undefined) {
    const jobCtl = options.jobCtl ?? defaultWindowsJobCtl;
    const outcome = await jobCtl({
      jobName: expected.jobName,
      pid,
      ...(expected.jobBirthFileTime === undefined
        ? {}
        : { birthFileTime: expected.jobBirthFileTime }),
    });
    if (outcome === "already-gone") return { pid, outcome: "already-gone" };
    if (outcome === "terminated") return { pid, outcome: "terminated" };
    // identity-lost / still-running / helper errors all mean the owned
    // tree was NOT provably reclaimed — report still-running so the
    // caller retains the ownership evidence and refuses success.
    return { pid, outcome: "still-running" };
  }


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
