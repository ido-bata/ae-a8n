#!/usr/bin/env node
/**
 * The job runner for an isolated macOS session.
 *
 * It runs **inside** the session of the test user — the one that was logged
 * in through a fast user switch, not the console session. Everything it does
 * therefore happens in that session: the After Effects it starts is that
 * user's, the Apple Events it sends go to that user's After Effects, and the
 * screen it captures is that user's screen.
 *
 * The controller (another session, often the console one) writes a job file;
 * this agent picks it up, runs it, and writes the result back. No root, no
 * `launchctl asuser`, no TCC database editing: the agent is an ordinary
 * program in an ordinary logged-in session.
 *
 *   node runner-agent.mjs --root "$shared"
 *
 * Job file:   <root>/jobs/<id>.job.json   { "id": "...", "command": ["node", "..."] }
 * Result:     <root>/results/<id>.result.json
 * Log:        <root>/logs/<id>.log
 */
import { readdir, readFile, writeFile, appendFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { execFileSync as syncExecFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { watchdogStatus } from "./terminal-job.mjs";

import {
  assertJobRunnable,
  assertJobSession,
  auditedAgentOutcome,
  consoleUid,
  diffSessionPersistence,
  ensureSharedDir,
  sessionPersistenceSnapshot,
  sharedDirStillUsable,
  jobFileIsTrusted,
  SHARED_SESSION_ROOT,
} from "./rules.mjs";
import {
  admitRouteOrBlock,
  readIndependentVerdict,
  spawnIndependentWatchdog,
} from "../admission.mjs";

const POLL_MS = 500;
const SELF = fileURLToPath(import.meta.url);
/** The exit status `timeout(1)` uses, so a killed job is not read as exit 1. */
const TIMEOUT_EXIT_CODE = 124;
/**
 * How long a job that ignored SIGTERM gets before it is killed outright.
 * Without it, a child that never exits (an After Effects blocked on a dialog)
 * would keep the agent's single poll loop stuck forever.
 */
const KILL_GRACE_MS = 5_000;
/**
 * How long the agent waits for the independent watchdog's verdict after
 * the job settles. The watchdog verifies residuals once the done marker
 * lands; a verdict that never appears is recorded as `null` — absent
 * evidence is "unknown", never a pass.
 */
const WATCHDOG_VERDICT_WAIT_MS = 15_000;

function parseArgs(argv) {
  let root = SHARED_SESSION_ROOT;
  let allowUid;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--root") {
      root = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--allow-uid") {
      allowUid = Number(argv[index + 1]);
      index += 1;
    }
  }
  return { root: resolve(root), allowUid };
}

/** The login session this process is in, as macOS reports it. */
function readSession() {
  try {
    const text = syncExecFileSync("launchctl", ["print", `gui/${process.getuid()}`], { encoding: "utf-8" });
    const asid = /\b(?:gui )?asid = (\d+)/.exec(text);
    const kind = /^\s*session = (\w+)\s*$/m.exec(text);
    return {
      uid: process.getuid(),
      username: syncExecFileSync("id", ["-un"], { encoding: "utf-8" }).trim(),
      asid: asid === null ? null : Number(asid[1]),
      kind: kind === null ? "none" : kind[1],
    };
  } catch {
    return { uid: process.getuid(), username: "unknown", asid: null, kind: "none" };
  }
}

async function main() {
  const { root, allowUid } = parseArgs(process.argv.slice(2));
  // Debug-route admission (#641 D04): the agent executes job commands
  // that can reach a real host; it must hold a qualified route record
  // before polling for work. Currently unqualified -> refuses (BLOCKED).
  await admitRouteOrBlock({ routeId: "isolated-session-orchestrator" });
  const jobs = join(root, "jobs");
  const results = join(root, "results");
  const logs = join(root, "logs");
  const session = readSession();
  const consoleUidNow = consoleUid();
  if (session.uid === consoleUidNow) {
    // Running jobs here would run them on the screen the human is looking
    // at. That is the one thing this agent exists to avoid, so it refuses
    // rather than warn: measured 2026-11-03, an agent left running in the
    // console session would otherwise have executed any job it found.
    process.stderr.write(
      `[ae-a8n session agent] refusing to start: uid ${session.uid} owns the console. ` +
        "This agent must run inside the isolated account's own GUI session. No job is run.\n",
    );
    process.exitCode = 1;
    return;
  }
  // Jobs are accepted only from the account that drives the session (the
  // console user, unless one is named). The jobs directory is world-writable
  // so the other account can write there; without this check any local
  // process could have code run as the test user.
  const trustedUid = Number.isInteger(allowUid) ? allowUid : consoleUidNow;
  if (!Number.isInteger(trustedUid) || trustedUid < 0) {
    process.stderr.write(
      "[ae-a8n session agent] refusing to start: the controlling uid could not be determined " +
        "(pass --allow-uid). No job is run.\n",
    );
    process.exitCode = 1;
    return;
  }
  // Only now, having refused every reason to not run at all, touch the
  // shared directories.
  const sharedDirs = [
    [jobs, "job"],
    [results, "result"],
    [logs, "log"],
  ];
  for (const [dir, what] of sharedDirs) {
    ensureSharedDir(dir, what);
  }
  const banner = {
    startedAt: new Date().toISOString(),
    session,
    consoleUid: consoleUidNow,
    trustedUid,
    isolated: session.uid !== consoleUidNow,
  };
  // Diagnostic only: no job depends on it. A file the other account left
  // behind in the sticky results directory cannot be replaced from here
  // (EACCES), and that must not stop the agent.
  try {
    await writeResult(join(results, "agent.json"), JSON.stringify(banner, null, 2));
  } catch (error) {
    process.stderr.write(
      `[ae-a8n session agent] could not write the startup banner: ${
        error instanceof Error ? error.message : String(error)
      }. Continuing.\n`,
    );
  }
  process.stdout.write(
    `[ae-a8n session agent] uid ${session.uid} (${session.username}), session ${session.kind} asid ${session.asid}, ` +
      `console uid ${consoleUidNow}, accepting jobs from uid ${trustedUid}. Waiting for jobs in ${jobs}\n`,
  );

  // Files that were looked at and refused. Without this, a foreign file in the
  // shared directory (a symlink, or one writable by everyone) is re-checked
  // and re-reported every poll, and the log fills with the same line forever.
  const ignored = new Set();
  let dirsDegraded = false;

  for (;;) {
    // Either account can change a shared directory's mode after setup, and
    // a decayed directory lets a job file be swapped between the trust check
    // and the read. The contract is re-proven every poll; while it fails, no
    // new job is started (a job already running is never interrupted).
    let dirsUsable = true;
    for (const [dir] of sharedDirs) {
      let info = null;
      try {
        info = lstatSync(dir);
      } catch {
        info = null;
      }
      if (info === null || !sharedDirStillUsable(info, session.uid)) {
        dirsUsable = false;
        break;
      }
    }
    if (!dirsUsable) {
      if (!dirsDegraded) {
        dirsDegraded = true;
        process.stderr.write(
          "[ae-a8n session agent] a shared directory no longer satisfies the sticky/writable contract; " +
            `no job is run until it does. Waiting for jobs in ${jobs}\n`,
        );
      }
      await new Promise((done) => setTimeout(done, POLL_MS));
      continue;
    }
    if (dirsDegraded) {
      dirsDegraded = false;
      process.stderr.write("[ae-a8n session agent] the shared directories are usable again; jobs resume.\n");
    }
    let entries = [];
    try {
      entries = await readdir(jobs);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.endsWith(".job.json")) continue;
      const id = entry.slice(0, -".job.json".length);
      const jobPath = join(jobs, entry);
      const resultPath = join(results, `${id}.result.json`);
      if (existsSync(resultPath)) {
        // Already done; the controller has not collected it yet.
        continue;
      }
      if (ignored.has(entry)) {
        continue;
      }
      if (!(await isTrustedJob(jobPath, trustedUid))) {
        ignored.add(entry);
        process.stderr.write(
          `[ae-a8n session agent] ignored ${entry}: it is not a file written by uid ${trustedUid}. No job was run.\n`,
        );
        continue;
      }
      try {
        const audit = await handleJob({ id, jobPath, resultPath, logs, session, jobs, root });
        if (audit?.quarantine) {
          process.stderr.write(`[ae-a8n session agent] QUARANTINE: closure audit failed for ${id}; stopping.\n`);
          process.exitCode = 1;
          return;
        }
      } catch (error) {
        // Publishing the result can fail (a foreign file at the result path in
        // the sticky directory, a full disk). The command itself may already
        // have run; closure is unknown. Do not accept another job.
        process.stderr.write(
          `[ae-a8n session agent] could not publish a result for ${id}: ${
            error instanceof Error ? error.message : String(error)
          }. QUARANTINE: stopping the agent.\n`,
        );
        process.exitCode = 1;
        return;
      }
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

/**
 * Reads, checks and runs one job, and publishes its result.
 *
 * Throws when the result could not be published. A refusal is not an error:
 * that refusal *is* a result, and the controller is entitled to read it.
 */
async function handleJob({ id, jobPath, resultPath, logs, session, jobs, root }) {
  let job;
  try {
    job = JSON.parse(await readFile(jobPath, "utf-8"));
  } catch (error) {
    await writeResult(resultPath, {
      id,
      ok: false,
      error: `the job file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      session,
      startedAt: new Date().toISOString(),
    });
    return;
  }
  try {
    assertJobSession(job, session);
    if (job?.id !== id) {
      throw new Error(`the job file says id ${job?.id}, not ${id}; it was not run.`);
    }
  } catch (error) {
    await writeResult(resultPath, {
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      session,
      startedAt: new Date().toISOString(),
    });
    return;
  }
  return runJob({ id, job, resultPath, logs, session, jobs, root });
}

async function writeResult(path, payload) {
  // Published by rename: the controller polls for this path and parses it as
  // soon as it exists, so a direct write can be read half-finished.
  const tmpPath = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o644 });
    await rename(tmpPath, path);
  } catch (error) {
    // A rename over a file the other account owns is refused in a sticky
    // directory. Do not leave the half-written temporary behind.
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Whether a job file may be run. The rule itself is in rules.mjs,
 * where it is checked without a second session; only the `lstat` is here.
 */
async function isTrustedJob(path, trustedUid) {
  try {
    return jobFileIsTrusted(await lstat(path), trustedUid);
  } catch {
    return false;
  }
}

/** Whether this account owns the console — including when that is unknowable. */
function consoleIsOwn(uid, consoleUidNow) {
  return !Number.isInteger(consoleUidNow) || consoleUidNow < 0 || consoleUidNow === uid;
}

/**
 * Appends to a job's log without ever taking the agent down.
 *
 * A log is diagnostic: losing it must not lose the job. An un-awaited
 * `appendFile` that rejects (EACCES, a full disk) would be an unhandled
 * rejection, which Node turns into a process exit — stopping every later job
 * too, mid-run.
 */
function appendLog(logPath, id, chunk) {
  appendFile(logPath, chunk).catch((error) => {
    process.stderr.write(
      `[ae-a8n session agent] the log for ${id} could not be written: ${
        error instanceof Error ? error.message : String(error)
      }. The job continues.\n`,
    );
  });
}

/** The deadline the controller gave this job, or undefined for none. */
function jobTimeoutMs(job) {
  const value = job?.timeoutMs;
  // A payload written before the controller sent a run timeout has no field.
  // Anything that is not a positive integer is not a deadline: it is not
  // turned into "never" silently — the job's own `deadline` bounds the run
  // instead (see runJob), and a job with neither is refused before this.
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

export async function runJob({ id, job, resultPath, logs, session, jobs, root, consoleUid: consoleUidFixture }) {
  // `consoleUid` (the /dev/console owner) is macOS-shaped: anywhere it
  // cannot be read the answer is "unknown", which fails closed. The
  // options-level override exists so fixtures on non-macOS hosts can
  // exercise the deadline wiring; it is never reachable from a job
  // file — `handleJob` does not forward it.
  const readConsoleUid = () =>
    consoleUidFixture === undefined ? consoleUid() : consoleUidFixture;
  const startedAt = new Date().toISOString();
  const logPath = join(logs, `${id}.log`);
  const command = Array.isArray(job.command) ? job.command : [];
  if (command.length === 0) {
    await writeResult(resultPath, { id, ok: false, error: "the job has no command", session, startedAt });
    return;
  }
  // Checked here, immediately before the command would start: the controller
  // may have timed out while this agent was busy with an earlier job, and a
  // cancellation (or a deadline now in the past) means the caller was already
  // told this work did not finish. Running it then would execute an operation
  // out of band.
  const cancelled = existsSync(join(jobs, `${id}.cancel`));
  try {
    assertJobRunnable(job, Date.now(), cancelled);
  } catch (error) {
    await writeResult(resultPath, {
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      session,
      startedAt,
    });
    return;
  }
  // A fast user switch is how the human reaches this session, and it can put
  // this account on the console while the agent is running. Checking only at
  // startup would then run jobs on the screen the human is looking at.
  if (consoleIsOwn(session.uid, readConsoleUid())) {
    await writeResult(resultPath, {
      id,
      ok: false,
      error:
        "this account owns the console now (or the console's owner cannot be read); the job was not run, " +
        "because running it would happen on the screen the user is looking at.",
      session,
      onConsole: true,
      startedAt,
    });
    return;
  }
  const cwd = typeof job.cwd === "string" ? job.cwd : process.cwd();
  appendLog(logPath, id, `--- ${startedAt} ${command.join(" ")}\n`);
  // `assertJobRunnable` above guarantees a finite `deadline`, so a job that
  // carries no run timeout is still bounded: it may not outlive the moment
  // the caller stopped waiting for it.
  const timeoutMs = jobTimeoutMs(job) ?? Math.max(1_000, job.deadline - Date.now());
  // Independent deadline enforcer (#636): the `timeout` option and the
  // SIGKILL escalation below live in this process — if the agent dies
  // they die with it. The detached watchdog owns T/D measured from the
  // recorded spawn instant and still fires afterwards. It targets the
  // child's process group (`detached` makes the child its own group
  // leader), which is exactly the population this agent spawned.
  // setsid'd or LaunchServices-detached descendants can still escape
  // the group — that limit is what the verdict's residual probe
  // reports, and non-escape containment remains the route record's
  // separate, still-unproven question on macOS.
  const admissionDir = join(root, "admission", id);
  await mkdir(admissionDir, { recursive: true });
  const spawnFilePath = join(admissionDir, "spawn.json");
  // Persistence audit (#636): the watchdog's pgid target cannot see a
  // payload that registered launchd persistence — snapshot before the
  // spawn so the settle diff can report what appeared during the window.
  const persistenceBefore = sessionPersistenceSnapshot();
  let watchdog;
  const nonce = randomUUID();
  try {
    watchdog = await spawnIndependentWatchdog({
      spawnFilePath,
      nonce,
      tMs: timeoutMs,
      dMs: timeoutMs + KILL_GRACE_MS + WATCHDOG_VERDICT_WAIT_MS,
      dir: admissionDir,
      excludePids: [process.pid],
    });
    if (watchdog.nonce !== nonce || !Number.isSafeInteger(watchdog.pid) || watchdog.pid <= 1) {
      throw new Error("missing watchdog launch identity");
    }
  } catch (error) {
    await writeResult(resultPath, {
      id,
      ok: false,
      error:
        "independent deadline watchdog unavailable: " +
        `${error instanceof Error ? error.message : String(error)}; ` +
        "the job was not run — an unbounded attempt is never admitted",
      session,
      startedAt,
    });
    return;
  }
  let killedForTimeout = false;
  const spawnedAt = Date.now();
  const outcome = await new Promise((done) => {
    // spawn(), not execFile(): only spawn honours `detached`, which is
    // what makes the child its own process-group leader — the pgid the
    // watchdog's --pgid target must address. execFile leaves the child
    // in the agent's group, so the recorded pid would name a group that
    // does not exist and every residual probe would lie "zero".
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: { ...process.env, ...(job.env ?? {}) },
      // Own process group so the watchdog's --pgid kill reaches the
      // whole owned tree and nothing else. stdin is /dev/null: a job
      // that reads stdin gets EOF instead of blocking on a pipe the
      // agent never writes to.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Publish the spawn record the pre-launched watchdog waits for;
    // T/D are measured from `at`, so the deadline covers the whole run
    // from the spawn instant rather than from watchdog arming. A spawn
    // failure leaves no record: the watchdog reports spawn-timeout.
    if (child.pid !== undefined) {
      writeFile(spawnFilePath, JSON.stringify({ pid: child.pid, at: spawnedAt })).catch(() => {});
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let buffered = 0;
    let bufferOverflow = false;
    const collect = (chunks) => (chunk) => {
      appendLog(logPath, id, chunk);
      buffered += chunk.length;
      // Same ceiling execFile's maxBuffer enforced: past it the child
      // is killed rather than allowed to fill memory unboundedly.
      if (buffered > 64 * 1024 * 1024) {
        bufferOverflow = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    };
    child.stdout?.on("data", collect(stdoutChunks));
    child.stderr?.on("data", collect(stderrChunks));
    let settled = false;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      done({
        error,
        pgid: child.pid,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    };
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (bufferOverflow) {
        finish(Object.assign(new Error("maxBuffer length exceeded"), { code: "ENOBUFS" }));
        return;
      }
      if (code === 0) {
        finish(null);
        return;
      }
      // Mirror execFile's error shape: a numeric `code` for an exit
      // status, `killed`/`signal` when the deadline path ended it.
      finish(
        Object.assign(
          new Error(
            signal !== null
              ? `Command failed: killed by ${String(signal)}`
              : `Command failed with exit code ${String(code)}`,
          ),
          {
            ...(typeof code === "number" ? { code } : {}),
            ...(signal !== null ? { signal, killed: true } : {}),
          },
        ),
      );
    });
    if (timeoutMs !== undefined) {
      // The controller's --timeout bounds its own poll; without passing it
      // on, a child that never returns (After Effects blocked on a dialog)
      // would own the agent's only poll loop forever, and would keep After
      // Effects open for every later run's preflight. SIGTERM once, then
      // escalate to SIGKILL, which cannot be ignored — the process-group
      // kill itself belongs to the independent watchdog at the same T.
      const term = setTimeout(() => {
        killedForTimeout = true;
        child.kill("SIGTERM");
      }, timeoutMs);
      const escalate = setTimeout(() => {
        killedForTimeout = true;
        child.kill("SIGKILL");
      }, timeoutMs + KILL_GRACE_MS);
      child.once("close", () => {
        clearTimeout(term);
        clearTimeout(escalate);
      });
    }
  });
  const failed = outcome.error !== null && outcome.error !== undefined;
  // Settle the attempt, then collect the watchdog's independent verdict.
  // The verdict — not this process's own opinion — is the deadline
  // evidence; null means the enforcer never reported, which is "unknown".
  watchdog.settle();
  const deadline = {
    budgetMs: timeoutMs,
    binding: { nonce, watchdogPid: watchdog.pid, pgid: outcome.pgid },
    watchdog: await readIndependentVerdict(watchdog, WATCHDOG_VERDICT_WAIT_MS).catch(() => null),
  };
  const timedOut = killedForTimeout || outcome.error?.killed === true ||
    outcome.error?.code === "ETIMEDOUT" || watchdogStatus(deadline) === "timeout-terminated";
  const persisted = diffSessionPersistence(persistenceBefore, sessionPersistenceSnapshot());
  // Preserve timeout(1)'s status even if the persistence audit also fails.
  const childExit = timedOut ? TIMEOUT_EXIT_CODE : failed ? outcome.error.code || 1 : 0;
  const audit = auditedAgentOutcome(childExit, persisted, deadline);
  await writeResult(resultPath, {
    id,
    ...audit,
    ...(timedOut ? { timedOut: true } : {}),
    error: failed ? String(outcome.error.message ?? outcome.error) :
      audit.quarantine ? "Watchdog closure or persistence audit failed" : undefined,
    stdout: outcome.stdout ?? "",
    stderr: outcome.stderr ?? "",
    session,
    // What the console looked like when the job finished. The controller
    // checks this; a job that ran while the console moved here did not run in
    // isolation, whatever its exit code.
    onConsole: consoleIsOwn(session.uid, readConsoleUid()),
    startedAt,
    endedAt: new Date().toISOString(),
    deadline,
    // Changes and unreadable surfaces are observations, not cleanup.
    containment: {
      persisted,
    },
  });
  process.stdout.write(`[ae-a8n session agent] job ${id} finished\n`);
  return audit;
}

// Importable for fixtures: `main()` only runs when this file is the
// entrypoint, so tests can exercise `runJob`'s deadline wiring without
// tripping the admission-gated poll loop.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === SELF) {
  await main();
}
