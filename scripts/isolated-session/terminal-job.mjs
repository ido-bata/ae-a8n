#!/usr/bin/env node
/**
 * In-session job runner for the isolated-session `terminal` substrate
 * (#636). Published into the shared root's probe/ directory by run.mjs
 * and executed by the generated .command launcher inside the target
 * user's Terminal.app session.
 *
 * The raw-shell launcher this replaces ran `/bin/sh <cmd>` with no
 * deadline enforcer: if the payload hung (a modal-blocked After Effects,
 * a wedged script), run.mjs's own timeout only stopped *waiting* — the
 * command kept running in the test session unbounded. This runner gives
 * the terminal lane the same enforcement the native lane has: the
 * command spawns detached (own process group), the independent
 * deadline watchdog is armed first in --spawn-file mode so T/D are
 * measured from the spawn instant and still fire if this runner dies,
 * and the verdict is recorded into the DONE file the controller reads.
 *
 * Self-contained by contract: it runs as the target uid, which may not
 * be able to read the controller's checkout, so it imports node
 * builtins only. Its sibling deadline-watchdog.mjs is published next to
 * it into the same probe/ directory.
 *
 * Usage (all paths absolute, inside the shared root):
 *   node terminal-job.mjs --id <id> --command-file <path> \
 *     --root <shared root> --timeout-ms <ms> \
 *     --done <path> --out <path> --err <path>
 *
 * The DONE file keeps the launcher's key=value contract
 * (uid/username/asid/onconsole/exit) and adds `watchdog=<verdict>`.
 * Residual limits are the watchdog's own: a setsid'd descendant escapes
 * the process-group target and is what the verdict's residual probe
 * reports — non-escape containment remains the route record's separate
 * question.
 */

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants, homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Same budgets runner-agent uses: kill grace, then verdict wait. */
const KILL_GRACE_MS = 5_000;
const VERDICT_WAIT_MS = 15_000;
/** Hard cap past D: if the child still has not closed, enforce locally. */
const SETTLE_CAP_MS = 30_000;
const PROBE_POLL_MS = 100;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${arg} needs a value`);
    }
    options[arg.slice(2)] = value;
    i += 1;
  }
  for (const name of ["id", "command-file", "root", "timeout-ms", "done", "out", "err"]) {
    if (options[name] === undefined) {
      throw new Error(`--${name} is required`);
    }
  }
  const timeoutMs = Number(options["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive integer, not ${options["timeout-ms"]}`);
  }
  return { ...options, timeoutMs };
}

/** Session facts the controller's isolation assertions consume. */
function sessionFacts() {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    // A uid with no passwd entry still ran; report what we can.
  }
  let asid = "";
  try {
    const printed = spawnSync("launchctl", ["print", `gui/${uid}`], { encoding: "utf8" });
    const match = /asid = (\d+)/.exec(printed.stdout ?? "");
    if (match !== null) {
      asid = match[1];
    }
  } catch {
    // Unreadable from here: the field stays empty and the controller's
    // completeness check keeps waiting rather than reading a pass.
  }
  let onConsole = "";
  try {
    const owner = spawnSync("stat", ["-f", "%u", "/dev/console"], { encoding: "utf8" });
    onConsole = (owner.stdout ?? "").trim() === String(uid) ? "1" : "0";
  } catch {
    onConsole = "";
  }
  return { uid, username, asid, onConsole };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Persistence audit — duplicated from rules.mjs because this file is
// published into the shared root and must stay self-contained: the
// watchdog's pgid target cannot see a payload that registered launchd
// persistence, so the surfaces are snapshotted around the job window and
// the diff is written next to the verdict as evidence.
// ---------------------------------------------------------------------------

function captureText(argv) {
  try {
    const result = spawnSync(argv[0], argv.slice(1), {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    });
    // Non-zero exit is "no such surface" (e.g. `crontab -l` with no
    // crontab), matching rules.mjs's execFileSync-throws semantics.
    if (result.error || result.status !== 0) {
      return null;
    }
    return (result.stdout ?? "").trim();
  } catch {
    return null;
  }
}

function persistenceSnapshot() {
  const launchctlRaw = captureText(["launchctl", "list"]);
  const launchctl =
    launchctlRaw === null
      ? null
      : launchctlRaw
          .split("\n")
          .map((line) => line.trim().split(/\s+/).pop())
          .filter((label) => typeof label === "string" && label.length > 0)
          .sort();
  let launchAgents = null;
  try {
    launchAgents = readdirSync(join(homedir(), "Library", "LaunchAgents")).sort();
  } catch {
    // Unreadable stays null — distinct from "empty".
  }
  return { launchctl, launchAgents, crontab: captureText(["crontab", "-l"]) };
}

function diffPersistence(before, after) {
  const findings = [];
  const added = (kind, beforeNames, afterNames) => {
    if (!Array.isArray(beforeNames) || !Array.isArray(afterNames)) {
      return;
    }
    for (const name of afterNames) {
      if (!beforeNames.includes(name)) {
        findings.push({ kind, name });
      }
    }
  };
  added("launchctl", before.launchctl, after.launchctl);
  added("launchAgents", before.launchAgents, after.launchAgents);
  if (before.crontab !== null && after.crontab !== null && before.crontab !== after.crontab) {
    findings.push({ kind: "crontab", name: "crontab content changed" });
  } else if (before.crontab === null && after.crontab !== null && after.crontab.length > 0) {
    findings.push({ kind: "crontab", name: "crontab installed" });
  }
  return findings;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const watchdogScript = join(here, "deadline-watchdog.mjs");
  const spawnFile = join(here, `${options.id}.spawn.json`);
  const verdictPath = join(here, `${options.id}.watchdog.json`);
  const watchdogDone = join(here, `${options.id}.watchdog.done`);
  const tMs = options.timeoutMs;
  const dMs = tMs + KILL_GRACE_MS + VERDICT_WAIT_MS;

  // Arm the independent enforcer BEFORE the target exists: it waits for
  // the spawn record and measures T/D from the recorded spawn instant,
  // so a dead runner cannot leave the job unbounded. A watchdog that
  // cannot start means the job does not run — an unbounded attempt is
  // never admitted (same fail-closed rule as runner-agent).
  let watchdog;
  try {
    watchdog = spawn(
      process.execPath,
      [
        watchdogScript,
        "--spawn-file", spawnFile,
        "--t", String(tMs),
        "--d", String(dMs),
        "--verdict", verdictPath,
        "--done", watchdogDone,
      ],
      { detached: true, stdio: "ignore" },
    );
    watchdog.unref();
  } catch {
    watchdog = null;
  }
  if (watchdog === null || watchdog.pid === undefined) {
    writeDone(options, { exit: 1, watchdog: "unavailable" });
    return;
  }

  // Persistence audit: snapshot before the payload exists so the settle
  // diff reports what appeared during the window — the escape the
  // process-group watchdog cannot see.
  const persistenceBefore = persistenceSnapshot();

  // detached: the child leads its own process group — the pgid the
  // watchdog's spawn-file record derives its kill target from. stdio
  // goes straight to the OUT/ERR files the controller reads back.
  const outFd = openSync(options.out, "w");
  const errFd = openSync(options.err, "w");
  const spawnedAt = Date.now();
  const child = spawn("/bin/sh", [options["command-file"]], {
    detached: true,
    stdio: ["ignore", outFd, errFd],
  });
  // The child holds its own duplicates; ours can close immediately.
  closeSync(outFd);
  closeSync(errFd);
  const spawnFailed = child.pid === undefined;
  if (!spawnFailed) {
    writeFileSync(spawnFile, JSON.stringify({ pid: child.pid, at: spawnedAt }));
  }

  const outcome = await new Promise((resolve) => {
    if (spawnFailed) {
      resolve({ code: 127, signal: null });
      return;
    }
    const cap = setTimeout(() => resolve({ code: null, signal: "SETTLE_CAP" }), dMs + SETTLE_CAP_MS);
    child.on("error", () => {
      clearTimeout(cap);
      resolve({ code: 127, signal: null });
    });
    child.on("close", (code, signal) => {
      clearTimeout(cap);
      resolve({ code, signal });
    });
  });

  // Settle: tell the watchdog the attempt is over so it does its one
  // residual probe, then wait for the verdict — absent evidence is
  // "unknown", recorded as such, never a pass.
  try {
    writeFileSync(watchdogDone, "settled\n");
  } catch {
    // The probe then reports whatever it finds; the verdict path is
    // still read below.
  }
  let verdict = "none";
  const verdictDeadline = Date.now() + VERDICT_WAIT_MS;
  while (Date.now() < verdictDeadline) {
    if (existsSync(verdictPath)) {
      try {
        const parsed = JSON.parse(readFileSync(verdictPath, "utf8"));
        verdict = typeof parsed?.outcome === "string" ? parsed.outcome : "unreadable";
      } catch {
        verdict = "unreadable";
      }
      break;
    }
    await sleep(PROBE_POLL_MS);
  }

  // If the child outlived even the settle cap the watchdog failed to
  // enforce; kill the group ourselves so this runner cannot leave it
  // running either, and say so in the record.
  let enforced = verdict;
  if (outcome.signal === "SETTLE_CAP" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone or not ours to signal; the verdict says which.
    }
    enforced = "enforcer-timeout";
  }

  const exitCode =
    outcome.code ?? (outcome.signal === null ? 1 : 128 + signalNumber(outcome.signal));
  const persisted = diffPersistence(persistenceBefore, persistenceSnapshot());
  if (persisted.length > 0) {
    try {
      writeFileSync(
        join(here, `${options.id}.persisted.json`),
        `${JSON.stringify({ id: options.id, persisted }, null, 2)}\n`,
      );
    } catch {
      // Evidence write failure does not hide the DONE field below.
    }
  }
  writeDone(options, { exit: exitCode, watchdog: enforced, persisted: persisted.length });
  for (const path of [spawnFile, watchdogDone]) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Probe litter is cosmetic; the verdict file stays as evidence.
    }
  }
}

function signalNumber(signal) {
  // Unknown names map to 1 rather than NaN so `exit=` stays readable.
  const value = constants.signals?.[signal];
  return Number.isInteger(value) ? value : 1;
}

function writeDone(options, { exit, watchdog, persisted = 0 }) {
  const facts = sessionFacts();
  const text =
    `uid=${facts.uid}\n` +
    `username=${facts.username}\n` +
    `asid=${facts.asid}\n` +
    `onconsole=${facts.onConsole}\n` +
    `exit=${exit}\n` +
    `watchdog=${watchdog}\n` +
    `persisted=${persisted}\n`;
  // Publish by rename, same as the launcher it replaces: the controller
  // polls for the file and must never read a half-written result.
  const tmp = `${options.done}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, options.done);
}

main().catch((error) => {
  process.stderr.write(
    `ae-a8n terminal job refused: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
