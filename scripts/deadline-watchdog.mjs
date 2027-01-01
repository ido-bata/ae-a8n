#!/usr/bin/env node
/**
 * Independent deadline watchdog for ae-a8n debug-execution boundary (#20,
 * debug-execution hard-timeout contract).
 *
 * This process is the deadline enforcer that survives worker death:
 * the worker spawns it detached (its own session on POSIX), passes the
 * owned process group id and monotonic budgets T/D, then may die —
 * the watchdog still terminates the group at T and verifies residuals
 * at D, writing a verdict JSON the operator (or a restarted worker)
 * can read.
 *
 * It never trusts the worker: no heartbeats, no extensions, no cancel
 * channel. `--done <path>` is the only early-out — the worker drops the
 * file when the runner outcome settles, and the watchdog then performs
 * one residual probe: empty group -> "completed", otherwise it records
 * the truth and exits (the worker's own closure check owns quarantine).
 *
 * Usage:
 *   node scripts/watchdog.mjs --pgid <pid> --t <ms> --d <ms> \
 *     [--grace <ms>] --verdict <path> [--done <path>]
 *   node scripts/watchdog.mjs --cgroup <path> --t <ms> --d <ms> \
 *     [--grace <ms>] --verdict <path> [--done <path>]
 *   node scripts/watchdog.mjs --spawn-file <path> [--cgroup <path>] \
 *     --t <ms> --d <ms> [--grace <ms>] [--spawn-wait <ms>] \
 *     [--nonce <string>] --verdict <path> [--done <path>]
 *
 * `--cgroup` targets a delegated cgroup v2 subtree ROOT (Linux): the
 * whole subtree is the containment boundary, so termination and the
 * residual probe enumerate every cgroup.procs below it recursively —
 * cgroup.procs is NOT recursive, and a job that migrates itself to a
 * sibling or ancestor cgroup inside the subtree must still be caught.
 *
 * The enforcer and its launch chain live INSIDE that subtree, so they
 * are excluded by pid: this watchdog's own pid, its ancestor chain
 * (which includes the worker), and any `--exclude-pid` values. The
 * root cgroup itself is never cgroup.kill'ed — that would kill the
 * enforcer before it can write a verdict — descendant cgroups are
 * killed atomically via their own cgroup.kill, and members parked
 * directly in ancestor cgroups are SIGKILLed individually.
 *
 * `--spawn-file` makes the watchdog the pre-launch enforcer (C01/C04):
 * it is spawned BEFORE the target and waits for the worker's spawn
 * record `{pid, at}` (wall-clock ms at spawn). T/D are then measured
 * from `at`, so the deadline budget starts at target spawn, not at
 * watchdog arming. For a pgid target the pid comes from the record; a
 * `--cgroup` target needs no pid (the whole subtree is the population).
 * If the record never appears the watchdog writes a `spawn-timeout`
 * verdict and exits — a target that was never reported is never
 * silently unenforced. `--nonce` is echoed into the verdict so a stale
 * verdict from an earlier same-id job cannot be mistaken for this one.
 *
 * Exit codes: 0 verdict written, 2 bad arguments. On win32 termination
 * uses `taskkill /PID /T /F` and the residual probe can only check the
 * root pid — descendants are unverifiable, so residual is "unknown"
 * (honest, never a pass).
 */

import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const POLL_MS = 100;
const DEFAULT_GRACE_MS = 5_000;
/** How late a deadline callback may run before it is itself a violation. */
const DEADLINE_GRACE_MS = 1_000;

function parseArgs(argv) {
  const options = { pgid: undefined, cgroup: undefined, t: undefined, d: undefined, grace: DEFAULT_GRACE_MS, verdict: undefined, done: undefined, spawnFile: undefined, spawnWait: 10_000, nonce: undefined, excludePids: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (arg === "--pgid") options.pgid = Number(next());
    else if (arg === "--cgroup") options.cgroup = next();
    else if (arg === "--t") options.t = Number(next());
    else if (arg === "--d") options.d = Number(next());
    else if (arg === "--grace") options.grace = Number(next());
    else if (arg === "--verdict") options.verdict = next();
    else if (arg === "--done") options.done = next();
    else if (arg === "--spawn-file") options.spawnFile = next();
    else if (arg === "--spawn-wait") options.spawnWait = Number(next());
    else if (arg === "--nonce") options.nonce = next();
    else if (arg === "--exclude-pid") {
      for (const part of String(next()).split(",")) {
        const pid = Number(part.trim());
        if (Number.isInteger(pid) && pid > 0) {
          options.excludePids.push(pid);
        }
      }
    }
    else throw new Error(`unexpected argument: ${arg}`);
  }
  return options;
}

function positive(name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} needs a positive number, not ${String(value)}`);
  }
  return value;
}

const isWindows = process.platform === "win32";

/** POSIX: signal 0 probes group existence; EPERM still means "exists". */
function posixGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM" ? true : false;
  }
}

function posixTerminate(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Windows: taskkill /T covers the tree; breakaway escapes are unproven. */
function windowsAlive(pid) {
  const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error !== undefined || result.status !== 0) {
    return null;
  }
  // CSV output: a live pid prints a row containing "","<pid>","...
  return result.stdout.includes(`"${pid}"`);
}

function windowsTerminate(pid) {
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    timeout: 15_000,
  });
}

function cgroupProcs(cgroupPath) {
  try {
    return readFileSync(join(cgroupPath, "cgroup.procs"), "utf8")
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return null;
  }
}

/** Pid chain from this process up to init — the launch infrastructure. */
function ancestorPids() {
  const pids = new Set([process.pid]);
  let pid = process.pid;
  for (let depth = 0; depth < 64; depth += 1) {
    let ppid = 0;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const match = /^PPid:\s*(\d+)/m.exec(status);
      ppid = match === null ? 0 : Number(match[1]);
    } catch {
      break;
    }
    if (!Number.isInteger(ppid) || ppid <= 1 || pids.has(ppid)) {
      break;
    }
    pids.add(ppid);
    pid = ppid;
  }
  return pids;
}

/** The cgroup dir itself plus every descendant dir (cgroupfs is a tree). */
function cgroupDirs(root, depth = 0) {
  const dirs = [root];
  if (depth >= 16) {
    return dirs;
  }
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      dirs.push(...cgroupDirs(join(root, entry.name), depth + 1));
    }
  }
  return dirs;
}

/**
 * Every non-infrastructure pid anywhere in the subtree. cgroup.procs is
 * per-cgroup (not recursive), so the whole tree must be walked: a job
 * that migrated into a sibling or ancestor cgroup is still a member.
 * `unknown` is set when any procs file cannot be read — an unreadable
 * subtree can never be reported as clean.
 */
function cgroupMembers(target) {
  const pids = new Set();
  let unknown = false;
  for (const dir of cgroupDirs(target.id)) {
    const list = cgroupProcs(dir);
    if (list === null) {
      unknown = true;
      continue;
    }
    for (const pid of list) {
      if (!target.infra.has(pid)) {
        pids.add(pid);
      }
    }
  }
  return { pids: [...pids], unknown };
}

function cgroupProbe(target) {
  const { pids, unknown } = cgroupMembers(target);
  if (unknown) {
    return "unknown";
  }
  return pids.length === 0 ? "zero" : "present";
}

function cgroupTerminate(target) {
  for (const pid of cgroupMembers(target).pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

function cgroupKillSweep(target) {
  // Atomic kill for every descendant cgroup: the watchdog is never a
  // member of a job cgroup, so its own cgroup.kill cannot reach it.
  // The subtree ROOT is excluded — killing it would kill this enforcer
  // (and the worker) before the verdict is written.
  for (const dir of cgroupDirs(target.id)) {
    if (dir === target.id) {
      continue;
    }
    try {
      writeFileSync(join(dir, "cgroup.kill"), "1");
    } catch {
      // gone or not delegated — the SIGKILL sweep below still applies
    }
  }
  // Members parked directly in ancestor cgroups (a job that migrated
  // to the subtree root) are outside every descendant kill — SIGKILL
  // them individually, sweeping until the population is stable.
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { pids } = cgroupMembers(target);
    if (pids.length === 0) {
      return;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    if (attempt < 4) {
      Atomics.wait(sleep, 0, 0, 25);
    }
  }
}

function probe(target) {
  if (target.kind === "cgroup") {
    return cgroupProbe(target);
  }
  if (isWindows) {
    // Only the root pid is observable; descendants after taskkill /T
    // (including breakaway) cannot be enumerated -> honest "unknown".
    const alive = windowsAlive(target.id);
    return alive === null ? "unknown" : alive ? "present" : "zero";
  }
  return posixGroupAlive(target.id) ? "present" : "zero";
}

function terminate(target) {
  if (target.kind === "cgroup") {
    cgroupTerminate(target);
    return;
  }
  if (isWindows) {
    windowsTerminate(target.id);
    return;
  }
  posixTerminate(target.id, "SIGTERM");
}

function forceKill(target) {
  if (target.kind === "cgroup") {
    cgroupKillSweep(target);
    return;
  }
  if (isWindows) {
    windowsTerminate(target.id);
    return;
  }
  posixTerminate(target.id, "SIGKILL");
}

function writeSpawnTimeoutVerdict(options, target) {
  writeFileSync(
    options.verdict,
    JSON.stringify(
      {
        outcome: "spawn-timeout",
        ...(target === null ? {} : { target }),
        firedAt: null,
        verifiedAt: null,
        residual: "unknown",
        platform: process.platform,
        watchdogPid: process.pid,
        ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
      },
      null,
      2,
    ),
  );
}

function arm(options, target, tMs, dMs) {
  const startedAt = performance.now();
  let firedAt = null;
  let settled = false;
  let killTimer = null;

  const writeVerdict = (outcome, residual) => {
    if (settled) {
      return;
    }
    settled = true;
    const verifiedAt = performance.now() - startedAt;
    writeFileSync(
      options.verdict,
      JSON.stringify(
        {
          outcome,
          target: target.kind === "cgroup" ? { cgroup: target.id } : { pgid: target.id },
          firedAt,
          verifiedAt,
          residual,
          platform: process.platform,
          watchdogPid: process.pid,
          ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
        },
        null,
        2,
      ),
    );
    process.exit(0);
  };

  // Early-out: the worker signals the runner outcome settled. The group
  // can still show members for a moment while the direct child is being
  // reaped, so probe a few times before believing "present"; "zero" must
  // hold on the last probe. Anything else is recorded truthfully (the
  // worker's own closure check owns quarantine).
  const DONE_PROBES = 10;
  const DONE_PROBE_MS = 150;
  const donePoll = options.done === undefined
    ? null
    : setInterval(() => {
        if (!existsSync(options.done)) {
          return;
        }
        clearInterval(donePoll);
        let attempts = 0;
        const probeUntilSettled = () => {
          attempts += 1;
          const residual = probe(target);
          if (residual === "present" && attempts < DONE_PROBES) {
            setTimeout(probeUntilSettled, DONE_PROBE_MS).unref();
            return;
          }
          if (residual === "present") {
            // Stragglers survived the job's own teardown — escaped
            // descendants parked elsewhere in the subtree. Kill them
            // before recording the verdict so "cleanup-pending" means
            // "we tried and it is still there", not "we never tried".
            forceKill(target);
            writeVerdict("cleanup-pending", probe(target));
            return;
          }
          writeVerdict(
            residual === "zero" ? "completed" : "cleanup-pending",
            residual,
          );
        };
        probeUntilSettled();
      }, POLL_MS);
  donePoll?.unref();

  // T and D timers must stay ref'd: they are the only thing keeping this
  // process alive until the verdict is written.
  setTimeout(() => {
    if (settled) {
      return;
    }
    firedAt = performance.now() - startedAt;
    terminate(target);
    killTimer = setTimeout(() => {
      killTimer = null;
      forceKill(target);
    }, options.grace);
    killTimer.unref();
  }, tMs);

  setTimeout(() => {
    if (settled) {
      return;
    }
    const elapsed = performance.now() - startedAt;
    const residual = probe(target);
    // A D callback running materially late means the deadline itself was
    // missed — a hard violation regardless of residuals.
    if (elapsed > dMs + DEADLINE_GRACE_MS) {
      writeVerdict("deadline-violation", residual);
      return;
    }
    writeVerdict(
      residual === "zero"
        ? firedAt !== null
          ? "timeout-terminated"
          : "completed"
        : "cleanup-pending",
      residual,
    );
  }, dMs);
}

function cgroupTarget(cgroupPath, excludePids) {
  if (process.platform !== "linux") {
    throw new Error("--cgroup containment is only available on linux");
  }
  if (!existsSync(join(cgroupPath, "cgroup.procs"))) {
    throw new Error(`--cgroup path has no cgroup.procs: ${cgroupPath}`);
  }
  // Infrastructure exclusion: the enforcer lives inside the delegated
  // subtree, so without this the watchdog would count (and kill) the
  // worker and itself. Ancestors cover the worker automatically — a
  // workload process can never be an ancestor of this watchdog.
  const infra = ancestorPids();
  for (const pid of excludePids ?? []) {
    infra.add(pid);
  }
  return { kind: "cgroup", id: cgroupPath, infra };
}

function pgidTarget(pgid) {
  const pid = positive("pgid", pgid);
  // Never target our own group or init: the pgid must be the owned
  // child's group, which the worker captured at spawn.
  if (pid <= 1 || pid === process.pid || pid === process.pgid) {
    throw new Error(`refusing suspicious pgid ${pid}`);
  }
  return { kind: "pgid", id: pid };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const tMs = positive("t", options.t);
  const dMs = positive("d", options.d);
  if (!(dMs >= tMs)) {
    throw new Error(`requires T <= D, got T=${tMs} D=${dMs}`);
  }
  if (options.verdict === undefined) {
    throw new Error("--verdict <path> is required");
  }
  const spawnWaitMs = positive("spawn-wait", options.spawnWait);

  if (options.spawnFile === undefined) {
    // Direct mode (fixtures/tests): the target is already known.
    if (options.cgroup !== undefined) {
      if (options.pgid !== undefined) {
        throw new Error("pass exactly one of --pgid or --cgroup");
      }
      arm(options, cgroupTarget(options.cgroup, options.excludePids), tMs, dMs);
      return;
    }
    arm(options, pgidTarget(options.pgid), tMs, dMs);
    return;
  }

  // Pre-launch enforcer mode: wait for the worker's spawn record, then
  // arm T/D measured from the recorded spawn instant.
  if (options.pgid !== undefined) {
    throw new Error("--spawn-file carries the pid; do not pass --pgid");
  }
  const cgroup = options.cgroup === undefined ? null : cgroupTarget(options.cgroup, options.excludePids);
  const spawnDeadline = Date.now() + spawnWaitMs;
  const spawnPoll = setInterval(() => {
    if (!existsSync(options.spawnFile)) {
      if (Date.now() >= spawnDeadline) {
        clearInterval(spawnPoll);
        writeSpawnTimeoutVerdict(
          options,
          cgroup === null ? null : { cgroup: cgroup.id },
        );
        process.exit(0);
      }
      return;
    }
    clearInterval(spawnPoll);
    let record;
    try {
      record = JSON.parse(readFileSync(options.spawnFile, "utf8"));
    } catch {
      record = undefined;
    }
    const pid = record !== null && typeof record === "object" ? record["pid"] : undefined;
    const at = record !== null && typeof record === "object" ? record["at"] : undefined;
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof at !== "number" ||
      !Number.isFinite(at)
    ) {
      writeSpawnTimeoutVerdict(
        options,
        cgroup === null ? null : { cgroup: cgroup.id },
      );
      process.exit(0);
    }
    // T/D are budgets from the spawn instant `at` (worker wall clock,
    // same host). Clamp so an already-late spawn still enforces.
    const remainingT = Math.max(1, at + tMs - Date.now());
    const remainingD = Math.max(remainingT + 1, at + dMs - Date.now());
    const target = cgroup ?? pgidTarget(pid);
    arm(options, target, remainingT, remainingD);
  }, 50);
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `ae-a8n deadline watchdog refused: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 2;
}
