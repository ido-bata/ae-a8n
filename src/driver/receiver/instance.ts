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
import type { ChildProcess } from "node:child_process";

import {
  macAppBundle,
  resolveInstall,
} from "../hosts/install-path.js";
import { psProcesses, type HostProcess } from "../hosts/host-processes.js";
import { readGuiSession, startInSession, type MacSession } from "../runtime/mac-session.js";
import type { OwnedProcess } from "../transport.js";

/** Environment variable the A8NReceiver plug-in reads for its channel root. */
export const RECEIVER_CHANNEL_ENV = "AE_A8N_RECEIVER_CHANNEL";

export type OwnedReceiverInstance = OwnedProcess & {
  /** The `.app` bundle `open -n` was asked to start. */
  readonly bundle: string;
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
  if (platform !== "darwin") {
    throw new Error(
      `owned receiver instances are only implemented on macOS (open -n); ` +
        `platform is ${platform}`,
    );
  }
  const install = resolveInstall(platform, {
    ...(options.installDir === undefined ? {} : { installDir: options.installDir }),
  });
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
   */
  readonly expected?: {
    readonly startedAt?: number;
    readonly executable?: string;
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
  if (platform !== "darwin") {
    throw new Error(
      `owned receiver instance termination is only implemented on macOS; platform is ${platform}`,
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
