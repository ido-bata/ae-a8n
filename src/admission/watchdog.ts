/**
 * Execution-boundary handle for the independent deadline watchdog
 * (#636, debug-execution admission contract).
 *
 * `scripts/deadline-watchdog.mjs` is spawned detached — its own
 * session on POSIX — so it owns the T/D deadlines even if the calling
 * orchestrator process dies. The caller's role is only to launch it
 * with the owned process group id (or cgroup subtree / spawn record)
 * and budgets, drop the `--done` marker when the attempt outcome
 * settles, and read the verdict file it writes.
 *
 * This is enforcement, not containment: the watchdog can only signal
 * the population it was given. Whether detached (setsid/launchd/XPC)
 * descendants escape that population is the containment question,
 * answered separately by `containment.ts` — still `unproven` for
 * real-host routes, which is why they stay refused.
 *
 * Scope: POSIX only. The Windows Job Object fixture in `jobwatchdog.ts`
 * cannot accept arbitrary targets or authorize real-host execution.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type WatchdogOutcome =
  | "completed"
  | "timeout-terminated"
  | "cleanup-pending"
  | "deadline-violation"
  | "spawn-timeout";

export type WatchdogVerdict = {
  readonly outcome: WatchdogOutcome;
  /** What the watchdog enforced against: a POSIX process group or a cgroup v2 path. Absent only for spawn-timeout verdicts that never learned a target. */
  readonly target?:
    | { readonly pgid: number }
    | { readonly cgroup: string }
    | { readonly job: string };
  readonly firedAt: number | null;
  readonly verifiedAt: number | null;
  readonly residual: "zero" | "present" | "unknown";
  readonly platform: string;
  readonly watchdogPid: number;
  /** Launch nonce echoed by the watchdog; callers accept only matching verdicts. */
  readonly nonce: string;
};

export type DeadlineWatchdog = {
  readonly nonce: string;
  /** Watchdog process id (its own session; survives caller death). */
  readonly pid: number | undefined;
  /** Path the watchdog writes its verdict JSON to. */
  readonly verdictPath: string;
  /** Path the caller touches to signal the attempt outcome settled. */
  readonly donePath: string;
  /** The spawned watchdog child, for tests/diagnostics. */
  readonly child: ChildProcess;
  /** Marks the attempt outcome settled; the watchdog then verifies once and exits. */
  readonly settle: () => void;
};

const DEFAULT_GRACE_MS = 5_000;
/** Buffer past D for the verdict file to appear before we stop waiting. */
const VERDICT_GRACE_MS = 2_000;

function watchdogScriptPath(): string {
  // src/admission/watchdog.ts -> <pkg>/scripts/deadline-watchdog.mjs
  // (works from src/ via tsx/vitest and from dist/ after build).
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "..", "scripts", "deadline-watchdog.mjs"), // dist/admission/
    join(here, "..", "..", "scripts", "deadline-watchdog.mjs"), // src/admission/
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] as string;
}

/**
 * Spawns the independent watchdog for an admitted attempt.
 *
 * `pgid` is the owned child pid — a detached child is its own
 * process-group leader on POSIX, so `--pgid` addresses exactly the
 * owned tree. `spawnFilePath` selects pre-launch mode instead: the
 * caller writes `{pid, at}` after spawn and the watchdog measures
 * T/D from `at`.
 *
 * tMs is the attempt budget; dMs must leave room for the kill grace
 * and residual verification.
 */
export function spawnDeadlineWatchdog(options: {
  /** Owned child pid — POSIX process-group leader. Omit when `spawnFilePath` carries it. */
  readonly pgid?: number;
  /**
   * Delegated cgroup v2 subtree ROOT (Linux) for non-escape
   * containment. Pass the subtree root, not a per-attempt child.
   */
  readonly cgroupPath?: string;
  /**
   * Pre-launch enforcer mode: path the caller writes `{pid, at}` to
   * after spawn. The watchdog waits for it and measures T/D from
   * `at`; without it a pgid or cgroup target is required instead.
   */
  readonly spawnFilePath?: string;
  /** Per-launch nonce echoed into the verdict; stale verdicts are rejected. */
  readonly nonce?: string;
  /**
   * Pids the cgroup enforcer must never count or signal — launch
   * infrastructure living inside the delegated subtree. The watchdog
   * always excludes itself and its own ancestor chain.
   */
  readonly excludePids?: readonly number[];
  readonly tMs: number;
  readonly dMs: number;
  readonly graceMs?: number;
  readonly dir: string;
  readonly scriptPath?: string;
}): DeadlineWatchdog {
  if (process.platform === "win32") {
    throw new Error(
      "independent deadline watchdog is POSIX-only; win32 supports only the fixed Job Object fixture",
    );
  }
  const hasDirectTarget =
    options.pgid !== undefined || options.cgroupPath !== undefined;
  if (options.spawnFilePath === undefined && !hasDirectTarget) {
    throw new Error(
      "spawnDeadlineWatchdog needs pgid, cgroupPath, or spawnFilePath",
    );
  }
  if (options.spawnFilePath !== undefined && options.pgid !== undefined) {
    throw new Error("spawnFilePath carries the pid; do not pass pgid");
  }
  const verdictPath = join(options.dir, "watchdog-verdict.json");
  const nonce = options.nonce ?? randomUUID();
  if (!nonce.trim()) throw new Error("watchdog nonce must not be empty");
  const donePath = join(options.dir, "watchdog-done");
  const script = options.scriptPath ?? watchdogScriptPath();
  const targetArgs =
    options.cgroupPath !== undefined
      ? ["--cgroup", options.cgroupPath]
      : options.pgid !== undefined
        ? ["--pgid", String(options.pgid)]
        : [];
  const child = spawn(
    process.execPath,
    [
      script,
      ...targetArgs,
      ...(options.spawnFilePath === undefined
        ? []
        : ["--spawn-file", options.spawnFilePath]),
      "--nonce",
      nonce,
      ...(options.excludePids === undefined || options.excludePids.length === 0
        ? []
        : ["--exclude-pid", options.excludePids.join(",")]),
      "--t",
      String(options.tMs),
      "--d",
      String(options.dMs),
      "--grace",
      String(options.graceMs ?? DEFAULT_GRACE_MS),
      "--verdict",
      verdictPath,
      "--done",
      donePath,
    ],
    {
      // detached -> own session on POSIX, so neither the caller's death
      // nor a group signal aimed at the caller can reach the watchdog.
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
  return {
    nonce,
    pid: child.pid,
    verdictPath,
    donePath,
    child,
    settle: () => {
      try {
        writeFileSync(donePath, new Date().toISOString());
      } catch {
        // A missing done marker only means the watchdog waits for D —
        // enforcement is unaffected, the verdict just arrives later.
      }
    },
  };
}

/**
 * Reads the watchdog verdict, waiting up to `timeoutMs` for the file.
 * Returns null when no verdict appears — an absent verdict is itself
 * evidence (watchdog died or was never spawned) and the caller treats
 * it as "unknown", never as a pass.
 */
export async function readWatchdogVerdict(
  watchdog: DeadlineWatchdog,
  timeoutMs: number,
): Promise<WatchdogVerdict | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(watchdog.verdictPath)) {
      try {
        const parsed: unknown = JSON.parse(
          readFileSync(watchdog.verdictPath, "utf8"),
        );
        if (isWatchdogVerdictFor(watchdog, parsed)) {
          return parsed;
        }
      } catch {
        // Partial write; retry until the deadline.
      }
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
}

const OUTCOMES: readonly WatchdogOutcome[] = [
  "completed",
  "timeout-terminated",
  "cleanup-pending",
  "deadline-violation",
  "spawn-timeout",
];
const RESIDUALS: readonly WatchdogVerdict["residual"][] = [
  "zero",
  "present",
  "unknown",
];

function isTarget(value: unknown): value is WatchdogVerdict["target"] {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const pgid = typeof record["pgid"] === "number";
  const cgroup = typeof record["cgroup"] === "string";
  const job = typeof record["job"] === "string";
  return [pgid, cgroup, job].filter(Boolean).length === 1;
}

/** Keep negative verdicts as evidence, but never accept a different launch. */
export function isWatchdogVerdictFor(
  watchdog: Pick<DeadlineWatchdog, "nonce" | "pid">,
  value: unknown,
): value is WatchdogVerdict {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const targetOk =
    record["outcome"] === "spawn-timeout"
      ? record["target"] === undefined || isTarget(record["target"])
      : isTarget(record["target"]);
  return (
    typeof record["outcome"] === "string" &&
    OUTCOMES.includes(record["outcome"] as WatchdogOutcome) &&
    targetOk &&
    (record["firedAt"] === null || typeof record["firedAt"] === "number") &&
    (record["verifiedAt"] === null || typeof record["verifiedAt"] === "number") &&
    typeof record["residual"] === "string" &&
    RESIDUALS.includes(record["residual"] as WatchdogVerdict["residual"]) &&
    record["platform"] === process.platform &&
    typeof watchdog.nonce === "string" &&
    watchdog.nonce.trim().length > 0 &&
    record["nonce"] === watchdog.nonce &&
    watchdog.pid !== undefined &&
    Number.isSafeInteger(watchdog.pid) &&
    watchdog.pid > 1 &&
    record["watchdogPid"] === watchdog.pid
  );
}

/** How long past D the caller waits for the verdict file. */
export function verdictWaitMs(dMs: number): number {
  return dMs + VERDICT_GRACE_MS;
}
