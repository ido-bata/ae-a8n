#!/usr/bin/env node
/**
 * In-session containment probe payload (#636 qualification evidence).
 *
 * This file is copied into the shared root by `containment-qualify.mjs`
 * and run as a job command inside the target user's session. It exists so
 * the qualification measurement exercises the REAL chain — job file →
 * runner-agent → independent watchdog — rather than a lookalike.
 *
 * Scenarios:
 *
 *   facts   Print this process's session/process facts as JSON and exit.
 *           Baseline: proves which uid/session the job actually ran in.
 *
 *   escape  Spawn one in-group sleeper and one setsid-detached sleeper
 *           carrying --token in argv, print their pids, then idle until
 *           the job deadline kills the group. The detached sleeper is the
 *           documented pgid-escape case: the watchdog verdict's residual
 *           probe cannot see it, so the driver checks for survivors
 *           host-side with pgrep — the honest measurement, not a pass.
 *
 * Output is a single JSON object on stdout; the driver's evidence record
 * keeps result.stdout verbatim alongside the watchdog verdict.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

function parseArgs(argv) {
  const options = { scenario: "facts", token: randomUUID().slice(0, 8) };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--scenario") {
      options.scenario = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--token") {
      options.token = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`unexpected argument: ${arg}`);
  }
  if (!["facts", "escape"].includes(options.scenario)) {
    throw new Error(`unknown scenario "${options.scenario}"`);
  }
  return options;
}

/** uid owning /dev/console, or -1 when unreadable — same rule as rules.mjs. */
function consoleUidNow() {
  try {
    return Number(
      execFileSync("stat", ["-f", "%u", "/dev/console"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
  } catch {
    return -1;
  }
}

function processGroup() {
  try {
    return Number(
      execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
  } catch {
    return null;
  }
}

function facts() {
  return {
    scenario: "facts",
    pid: process.pid,
    pgid: processGroup(),
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    username:
      typeof process.getuid === "function"
        ? execFileSync("id", ["-un"], { encoding: "utf-8" }).trim()
        : null,
    consoleUid: consoleUidNow(),
    argv: process.argv.slice(2),
  };
}

function escape(options) {
  // `exec -a` puts the marker into the sleeper's own argv[0] so the
  // driver's host-side `pgrep -f` can find survivors by token — `sleep`
  // itself cannot carry a marker argument.
  const spawnSleeper = (detached) =>
    spawn(
      "/bin/bash",
      ["-c", `exec -a ${detached ? "a8n-cq-escape" : "a8n-cq-group"}-${options.token} sleep 600`],
      { detached, stdio: "ignore" },
    );
  // In-group sleeper: inside the watchdog's pgid target — must die with it.
  const grouped = spawnSleeper(false);
  // setsid-detached sleeper: leaves the process group AND the session —
  // the documented escape the pgid watchdog cannot see.
  const detached = spawnSleeper(true);
  detached.unref();
  return {
    scenario: "escape",
    token: options.token,
    grouped: { pid: grouped.pid ?? null, marker: `a8n-cq-group-${options.token}` },
    detached: {
      pid: detached.pid ?? null,
      marker: `a8n-cq-escape-${options.token}`,
      session: "setsid-detached — outside the watchdog pgid target",
    },
    note:
      "this process idles until the job deadline; the watchdog verdict " +
      "and the driver's host-side pgrep together are the measurement",
  };
}

const options = parseArgs(process.argv.slice(2));
const report = options.scenario === "escape" ? escape(options) : facts();
process.stdout.write(`${JSON.stringify(report)}\n`);

if (options.scenario === "escape") {
  // Keep the event loop alive so the job outlives its timeoutMs and the
  // watchdog — not this process's own exit — is what ends the attempt.
  setInterval(() => {}, 60_000);
}
