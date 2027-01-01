/**
 * Owned-instance watchdog for the in-AE receiver route (Issues #744, #748).
 *
 * `open -n` starts the dedicated After Effects instance outside this
 * process's child list, so nothing in the caller reaps it if the caller
 * dies mid-launch or mid-session. The watchdog is a detached Node helper
 * armed BEFORE the spawn and reclaims the owned instance when the owner
 * is gone — but only ever signals a pid whose ownership is proven.
 *
 * Identity binding (#748): a bare pid is never authority. The watchdog
 * binds owner and owned identities by pid + process start time +
 * executable, re-verified from the process census immediately before
 * every signal, so pid reuse can never turn the watchdog into a killer
 * of an unrelated process.
 *
 * Owned-process proof comes from the private channel root, never from
 * a census diff alone:
 *
 * - `owned.json` — written by the transport the moment the census
 *   attributes the spawned pid (pid + startedAt + executable).
 * - the plug-in heartbeat `state.json` `pid` field — the plug-in's own
 *   `getpid()`, provable only by a process that loaded the plug-in
 *   through THIS session's private channel.
 *
 * If the owner dies (or the deadline hits) before either proof exists,
 * the watchdog waits a bounded grace for the heartbeat to identify the
 * instance. Still unproven at the end of the grace it writes
 * `watchdog-quarantine.json` and exits WITHOUT signalling — an
 * unattributable After Effects process is left running rather than
 * risking a wrong kill.
 *
 * Normal exits: the proven owned pid disappears (session `close()` /
 * `app.quit` reclamation), the channel is revoked with no owned proof
 * pending, or the owner pid is recycled (start-time mismatch counts as
 * owner-gone).
 *
 * The same file is the watchdog program: when invoked as
 * `node owned-watchdog.js --watchdog <channelDir> <ownerPid>
 * <ownerStartedAtMs> <deadlineEpochMs>` it runs the watch loop instead
 * of exporting the library.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  psProcesses,
  windowsProcesses,
  windowsSameInstall,
  type HostProcess,
} from "../hosts/host-processes.js";
import {
  JOB_CONTROL_ENV_BIRTH,
  JOB_CONTROL_ENV_NAME,
  JOB_CONTROL_ENV_PID,
  validJobProof,
  windowsJobControlEncodedCommand,
} from "./job-holder.js";
import { readReceiverChannelMeta, readReceiverHeartbeat } from "./channel.js";

// The win32 census is a synchronous PowerShell spawn (~1-2s), so a
// 500ms poll would run it back-to-back; 2s keeps the same observation
// cadence the async transport census uses (#761 CENSUS_CACHE_MS).
const POLL_MS = process.platform === "win32" ? 2_000 : 500;
const TERM_GRACE_MS = 8_000;
const KILL_WAIT_MS = 8_000;
/** Bound on waiting for owned-process proof after the owner is gone. */
const PROOF_GRACE_MS = 120_000;
/** `ps` lstart has whole-second resolution; same tolerance as `sameProcess`. */
const START_TIME_TOLERANCE_MS = 1_000;

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export type OwnedWatchdog = {
  readonly armedAtMonoMs?: number;
  /** The detached helper's pid, when the spawn succeeded. */
  readonly pid: number | undefined;
  /**
   * Resolves true only when the helper proves it is running: it wrote
   * its readiness record into the channel root (#766). A spawned pid
   * alone is not proof — exec can fail after spawn returns — so the
   * transport must await this before launching After Effects.
   */
  readonly ready: Promise<boolean>;
};

export type StartOwnedWatchdogOptions = {
  /** Private channel root the owned instance's plug-in reports into. */
  readonly channelDir: string;
  /** pid whose death means the owner is gone (the caller's `process.pid`). */
  readonly ownerPid: number;
  /**
   * Owner process start time (ms epoch) for pid-reuse detection. `0`
   * or omitted degrades the owner check to bare liveness.
   */
  readonly ownerStartedAtMs?: number;
  /**
   * Per-arm nonce echoed into the helper's readiness record, so a
   * stale file from an earlier arm can never satisfy this arm.
   */
  readonly armId?: string;
  /** Backstop: stop watching and reclaim after this many ms. */
  readonly deadlineMs?: number;
  /** How long to wait for the helper's readiness record. */
  readonly readyTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  /** Test seam: replaces the detached helper spawn. */
  readonly spawnWatchdog?: (
    script: string,
    args: readonly string[],
  ) => ChildProcess | undefined;
  readonly now?: () => number;
};

/** The proven identity of the owned After Effects process. */
export type OwnedProcessProof = {
  readonly pid: number;
  readonly startedAt: number;
  readonly executable: string;
  /**
   * Windows kernel creation identity (unix epoch µs, #730/#761). When
   * present it is the exact-match proof — a recycled pid can never
   * satisfy it — ahead of the startedAt tolerance.
   */
  readonly identity?: string;
  /**
   * Windows job-object evidence (#730): the named Job Object the owned
   * process was born into and its kernel creation FILETIME. When both
   * are recorded, reclaim binds the job — an atomic tree kill verified
   * against the birth stamp — instead of signalling a bare pid.
   */
  readonly jobName?: string;
  readonly jobBirthFileTime?: string;
};

/** `owned.json` — the transport's census-attributed spawn record. */
const OWNED_PROOF_FILE = "owned.json";
/** Written when the watchdog gives up on an unproven process. */
const QUARANTINE_FILE = "watchdog-quarantine.json";
/** Outcome record written after any reclaim attempt. */
const RESULT_FILE = "watchdog-result.json";
/**
 * Written by the helper as its first act (#766): proof the detached
 * process actually started, bound to this arm's nonce and pid. The
 * transport refuses to spawn After Effects until it observes this
 * record — a spawned-but-dead helper watches nothing.
 */
const READY_FILE = "watchdog-ready.json";
/** Upper bound on helper start confirmation before the launch refuses. */
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 50;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function writePrivateJson(path: string, value: unknown): void {
  const body = JSON.stringify(value);
  const part = `${path}.part`;
  writeFileSync(part, body, { mode: 0o600 });
  rmSync(path, { force: true });
  renameSync(part, path);
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Record the census-attributed owned process into the private channel
 * root so the watchdog can prove ownership without trusting a pid.
 * Called by the transport immediately after the spawn census returns.
 */
export function recordOwnedReceiverProcess(
  channelDir: string,
  owned: OwnedProcessProof,
): void {
  writePrivateJson(join(channelDir, OWNED_PROOF_FILE), {
    v: 1,
    pid: owned.pid,
    startedAt: owned.startedAt,
    executable: owned.executable,
    ...(owned.identity === undefined ? {} : { identity: owned.identity }),
    ...(owned.jobName === undefined ? {} : { jobName: owned.jobName }),
    ...(owned.jobBirthFileTime === undefined
      ? {}
      : { jobBirthFileTime: owned.jobBirthFileTime }),
  });
}

function readOwnedProofFile(channelDir: string): OwnedProcessProof | null {
  const raw = readJson(join(channelDir, OWNED_PROOF_FILE));
  if (
    raw === null ||
    raw.v !== 1 ||
    typeof raw.pid !== "number" ||
    !Number.isInteger(raw.pid) ||
    raw.pid <= 0 ||
    typeof raw.startedAt !== "number" ||
    !Number.isFinite(raw.startedAt) ||
    typeof raw.executable !== "string" ||
    raw.executable.length === 0
  ) {
    return null;
  }
  return {
    pid: raw.pid,
    startedAt: raw.startedAt,
    executable: raw.executable,
    ...(typeof raw.identity === "string" && /^\d{10,20}$/.test(raw.identity)
      ? { identity: raw.identity }
      : {}),
    ...(typeof raw.jobName === "string" && /^A8NJob-[0-9a-f]{32}$/.test(raw.jobName)
      ? { jobName: raw.jobName }
      : {}),
    ...(typeof raw.jobBirthFileTime === "string" && /^\d{10,20}$/.test(raw.jobBirthFileTime)
      ? { jobBirthFileTime: raw.jobBirthFileTime }
      : {}),
  };
}

function processStartMatches(
  candidate: HostProcess | undefined,
  startedAt: number,
): boolean {
  return (
    candidate !== undefined &&
    Number.isFinite(candidate.startedAt) &&
    Number.isFinite(startedAt) &&
    Math.abs(candidate.startedAt - startedAt) <= START_TIME_TOLERANCE_MS
  );
}

/**
 * Verify a candidate pid still names the SAME process: alive, same
 * start time (pid reuse produces a different lstart), same executable.
 */
function identityAlive(
  processes: readonly HostProcess[],
  proof: OwnedProcessProof,
): boolean {
  const found = processes.find((p) => p.pid === proof.pid);
  if (found === undefined || found.executable !== proof.executable) {
    return false;
  }
  // Kernel creation identity is exact on Windows (#730): when the
  // proof carries it, a census entry without it — or with a different
  // one — is a different process, never "close enough".
  if (proof.identity !== undefined) {
    return found.identity !== undefined && found.identity === proof.identity;
  }
  return processStartMatches(found, proof.startedAt);
}

function isAfterEffectsProcess(p: HostProcess | undefined): boolean {
  return (
    p !== undefined &&
    (p.executable.includes("After Effects") || /afterfx\.exe$/i.test(p.executable))
  );
}

/**
 * The host census for whichever platform this watchdog runs on. The
 * detached helper inherits `process.platform` from the machine it was
 * spawned on, so the choice needs no argv plumbing (#730).
 */
function hostProcesses(): HostProcess[] {
  return process.platform === "win32" ? windowsProcesses() : psProcesses();
}

export type ProvenOwned =
  | { readonly status: "live"; readonly proof: OwnedProcessProof }
  | { readonly status: "gone" }
  | { readonly status: "none" };

/**
 * Resolve the owned process from channel-root evidence only.
 * `owned.json` wins; the plug-in heartbeat `pid` is the fallback proof
 * (it can only come from a process that activated on this private
 * channel). A proof naming a dead or recycled pid is "gone" — nothing
 * left to reclaim.
 */
export function resolveProvenOwned(
  channelDir: string,
  processes: readonly HostProcess[],
): ProvenOwned {
  const recorded = readOwnedProofFile(channelDir);
  if (recorded !== null) {
    return identityAlive(processes, recorded)
      ? { status: "live", proof: recorded }
      : { status: "gone" };
  }
  let heartbeatPid: number | null = null;
  try {
    heartbeatPid = readReceiverHeartbeat(channelDir)?.pid ?? null;
  } catch {
    heartbeatPid = null;
  }
  if (heartbeatPid !== null) {
    const found = processes.find((p) => p.pid === heartbeatPid);
    if (found === undefined || !isAfterEffectsProcess(found)) {
      return { status: "gone" };
    }
    return {
      status: "live",
      proof: {
        pid: heartbeatPid,
        startedAt: found.startedAt,
        executable: found.executable,
        ...(found.identity === undefined ? {} : { identity: found.identity }),
      },
    };
  }
  return { status: "none" };
}

function channelRevoked(channelDir: string): boolean {
  try {
    return readReceiverChannelMeta(channelDir)?.revoked === true;
  } catch {
    return false;
  }
}

function ownerGone(
  ownerPid: number,
  ownerStartedAtMs: number,
  processes: readonly HostProcess[],
): boolean {
  if (!pidAlive(ownerPid)) return true;
  if (ownerStartedAtMs > 0) {
    const found = processes.find((p) => p.pid === ownerPid);
    // A live pid with a different start time is a recycled pid: the
    // owner is gone even though something else now holds the number.
    if (found === undefined || !processStartMatches(found, ownerStartedAtMs)) {
      return true;
    }
  }
  return false;
}

export type WatchdogTermination =
  | "terminated"
  | "killed"
  | "already-gone"
  | "identity-lost"
  | "still-running";

/**
 * Synchronous job-control for the watchdog reclaim path (#730): the
 * watchdog loop is single-threaded (`sleepSync`), so the helper is a
 * `spawnSync` one-shot — open the named job, re-verify a member's birth
 * FILETIME, `TerminateJobObject`. The outcome line maps onto the same
 * vocabulary as the signal path; anything unproven stays "still-running"
 * so the caller never claims a reclaim it cannot show.
 */
function terminateProvenOwnedJobSync(
  proof: OwnedProcessProof,
): WatchdogTermination {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      windowsJobControlEncodedCommand(),
    ],
    {
      env: {
        ...process.env,
        [JOB_CONTROL_ENV_NAME]: proof.jobName ?? "",
        [JOB_CONTROL_ENV_PID]: String(proof.pid),
        [JOB_CONTROL_ENV_BIRTH]: proof.jobBirthFileTime ?? "",
      },
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    },
  );
  if (result.status !== 0) return "still-running";
  const match = /A8N_JOB_OUTCOME=([^\r\n]+)/.exec(result.stdout ?? "");
  const value = match?.[1];
  if (value === "already-gone") return "already-gone";
  if (value === "terminated") return "terminated";
  if (value === "still-running") return "still-running";
  if (value === "identity-lost") return "identity-lost";
  // Helper crash, timeout, or an unrecognized outcome: the owned tree
  // was NOT provably reclaimed.
  return "still-running";
}

/**
 * Reclaim the proven owned process. Windows requires job and birth
 * evidence; macOS uses SIGTERM → bounded grace → SIGKILL,
 * re-verifying the FULL identity (pid + start time + executable) before
 * every signal; a pid recycled mid-grace is never signalled.
 */
export function terminateProvenOwned(
  proof: OwnedProcessProof,
  options: {
    readonly processes?: () => readonly HostProcess[];
    readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
    readonly sleepSync?: (ms: number) => void;
    readonly now?: () => number;
    readonly platform?: NodeJS.Platform;
    /** Test seam for the Windows job-control helper. */
    readonly jobCtlSync?: (proof: OwnedProcessProof) => WatchdogTermination;
  } = {},
): WatchdogTermination {
  const platform = options.platform ?? process.platform;
  // Job-object reclaim (#730): with job evidence the kill target is the
  // named kernel object, verified against the birth FILETIME inside the
  // helper — a recycled pid can never be signalled because the signal
  // never names a pid at all.
  if (platform === "win32") {
    if (!validJobProof(proof.jobName, proof.jobBirthFileTime)) return "identity-lost";
    const outcome = (options.jobCtlSync ?? terminateProvenOwnedJobSync)(proof);
    if (outcome !== "terminated" && outcome !== "already-gone") return outcome;
    if (!proof.executable) return "still-running";
    try {
      const rows = options.jobCtlSync && options.processes
        ? options.processes()
        : windowsProcesses();
      if (rows.some((p) => windowsSameInstall(p.executable, proof.executable) !== false)) {
        return "still-running";
      }
    } catch {
      return "still-running";
    }
    return outcome;
  }
  const processes = options.processes ?? hostProcesses;
  const signal = options.signal ?? ((p: number, s: NodeJS.Signals) => process.kill(p, s));
  const nap = options.sleepSync ?? sleepSync;
  const now = options.now ?? Date.now;
  const census = () => processes();

  const stillOurs = () => identityAlive(census(), proof);
  if (!stillOurs()) return "already-gone";
  try {
    signal(proof.pid, "SIGTERM");
  } catch {
    return stillOurs() ? "still-running" : "terminated";
  }
  const termDeadline = now() + TERM_GRACE_MS;
  while (now() < termDeadline) {
    if (!pidAlive(proof.pid)) return "terminated";
    nap(100);
  }
  if (!stillOurs()) return "terminated";
  try {
    signal(proof.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  const killDeadline = now() + KILL_WAIT_MS;
  while (now() < killDeadline) {
    if (!pidAlive(proof.pid)) return "killed";
    nap(100);
  }
  return stillOurs() ? "still-running" : "killed";
}

/** Watch loop run inside the detached helper process. */
function runWatchdog(
  channelDir: string,
  ownerPid: number,
  ownerStartedAtMs: number,
  deadlineEpochMs: number,
  armId: string,
): void {
  // First act: prove this helper is actually running. The record binds
  // the arm nonce and this process's pid so the arming side can tell a
  // live helper from a stale file or a different process (#766).
  try {
    writePrivateJson(join(channelDir, READY_FILE), {
      v: 1,
      armId,
      pid: process.pid,
      ownerPid,
      at: Date.now(),
    });
  } catch {
    /* readiness is best-effort; the arming side times out honestly */
  }
  const processes = hostProcesses;
  const triggered = () =>
    Date.now() >= deadlineEpochMs || ownerGone(ownerPid, ownerStartedAtMs, processes());

  // Normal watch: exit as soon as there is nothing left to reclaim.
  for (;;) {
    const proven = resolveProvenOwned(channelDir, processes());
    if (proven.status === "gone") return;
    if (proven.status === "none" && channelRevoked(channelDir)) return;
    if (triggered()) break;
    sleepSync(POLL_MS);
  }

  // Reclaim path: the owner is gone or the deadline hit. Wait a bounded
  // grace for proof (the plug-in may still be starting up and about to
  // heartbeat its pid); an unproven process is quarantined, never killed.
  const proofDeadline = Date.now() + PROOF_GRACE_MS;
  for (;;) {
    const proven = resolveProvenOwned(channelDir, processes());
    if (proven.status === "live") {
      const outcome = terminateProvenOwned(proven.proof);
      try {
        writePrivateJson(join(channelDir, RESULT_FILE), {
          v: 1,
          outcome,
          pid: proven.proof.pid,
          at: Date.now(),
        });
      } catch {
        /* marker is best-effort */
      }
      if (outcome !== "terminated" && outcome !== "killed" && outcome !== "already-gone") {
        try {
          writePrivateJson(join(channelDir, QUARANTINE_FILE), {
            v: 1,
            reason: "reclaim-unproven",
            outcome,
            pid: proven.proof.pid,
            ownerPid,
            at: Date.now(),
          });
        } catch {
          /* marker is best-effort */
        }
      }
      return;
    }
    if (proven.status === "gone") return;
    if (Date.now() >= proofDeadline) {
      try {
        writePrivateJson(join(channelDir, QUARANTINE_FILE), {
          v: 1,
          reason: "owner-gone-unproven",
          ownerPid,
          at: Date.now(),
        });
      } catch {
        /* marker is best-effort */
      }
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
  const channelDir = process.argv[3];
  const ownerPid = Number(process.argv[4]);
  const ownerStartedAtMs = Number(process.argv[5]);
  const deadlineEpochMs = Number(process.argv[6]);
  const armId = process.argv[7] ?? "";
  if (
    channelDir === undefined ||
    channelDir.length === 0 ||
    !Number.isInteger(ownerPid) ||
    ownerPid <= 0 ||
    !Number.isFinite(ownerStartedAtMs) ||
    ownerStartedAtMs < 0 ||
    !Number.isFinite(deadlineEpochMs)
  ) {
    process.exit(2);
  }
  runWatchdog(channelDir, ownerPid, ownerStartedAtMs, deadlineEpochMs, armId);
  process.exit(0);
}

/**
 * Poll the channel root for THIS arm's readiness record. Resolves
 * false on timeout or when the spawned pid dies before proving
 * itself. The poll timer stays ref'd: the detached helper is unref'd
 * too, so an unref'd wait would leave a standalone caller (one whose
 * only pending work is `await ready`) with an empty event loop —
 * Node would exit with an unsettled top-level await before the record
 * could land. The wait is bounded by `timeoutMs` either way.
 */
function confirmWatchdogReady(options: {
  readonly channelDir: string;
  readonly armId: string | undefined;
  readonly pid: number;
  readonly timeoutMs: number;
}): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  return new Promise((resolve) => {
    const poll = (): void => {
      const raw = readJson(join(options.channelDir, READY_FILE));
      if (
        raw !== null &&
        raw.v === 1 &&
        raw.pid === options.pid &&
        (options.armId === undefined || raw.armId === options.armId)
      ) {
        resolve(true);
        return;
      }
      if (!pidAlive(options.pid) || Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(poll, READY_POLL_MS);
    };
    poll();
  });
}

/**
 * Spawns the detached watchdog for an owned instance. Best-effort: a
 * spawn failure is reported through `pid === undefined` and
 * `ready === false`, never thrown — but `pid` alone is NOT proof the
 * helper runs; callers must await `ready`, which resolves only when
 * the helper writes its readiness record into the channel root.
 * Arm it BEFORE the spawn so a caller that dies inside the
 * spawn→attribute window still leaves a reclaimer behind.
 */
export function startOwnedInstanceWatchdog(
  options: StartOwnedWatchdogOptions,
): OwnedWatchdog {
  const notStarted = { pid: undefined, ready: Promise.resolve(false) };
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "win32") {
    return notStarted;
  }
  const deadlineMs = options.deadlineMs ?? 6 * 60 * 60 * 1000;
  const armedAtMonoMs = performance.now();
  const deadlineEpochMs = (options.now ?? Date.now)() + deadlineMs;
  const script = fileURLToPath(import.meta.url);
  const args = [
    "--watchdog",
    options.channelDir,
    String(options.ownerPid),
    String(Math.floor(options.ownerStartedAtMs ?? 0)),
    String(Math.floor(deadlineEpochMs)),
    options.armId ?? "",
  ];
  const spawnWatchdog =
    options.spawnWatchdog ??
    ((s: string, a: readonly string[]) => {
      const child = spawn(process.execPath, [s, ...a], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", () => {});
      child.unref();
      return child;
    });
  let pid: number | undefined;
  try {
    pid = spawnWatchdog(script, args)?.pid;
  } catch {
    return notStarted;
  }
  if (pid === undefined) {
    return notStarted;
  }
  return {
    pid,
    armedAtMonoMs,
    ready: confirmWatchdogReady({
      channelDir: options.channelDir,
      armId: options.armId,
      pid,
      timeoutMs: options.readyTimeoutMs ?? READY_TIMEOUT_MS,
    }),
  };
}
