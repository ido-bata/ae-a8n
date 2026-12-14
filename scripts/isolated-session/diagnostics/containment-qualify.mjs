#!/usr/bin/env node
/**
 * Containment qualification instrument for the isolated-session lane
 * (#636). Operator-run: it produces the evidence a route record's
 * `qualified` flip must cite — it does not flip anything itself, and it
 * is deliberately NOT behind `admitRouteOrBlock`: measuring whether the
 * chain contains a payload is definitionally a pre-qualification
 * activity, and gating it would deadlock qualification (the same reason
 * ae-farm's qualify.mjs drives the worker library directly).
 *
 * What it measures, through the REAL launch chain — offstage session
 * open → Terminal.app → probe/terminal-job.mjs → deadline-watchdog.mjs
 * (the same files run.mjs publishes for the terminal substrate):
 *
 *   facts    baseline: which uid/session/asid the payload actually ran in
 *   escape   one in-group sleeper + one setsid-detached sleeper; the
 *            watchdog must reap the group at T while the driver's
 *            host-side pgrep records whether the detached sleeper
 *            survives — and, critically, that it survives AS THE TARGET
 *            UID inside the target session (the containment domain),
 *            not escaped to the console user.
 *
 *   node containment-qualify.mjs --user test [--root /Users/Shared/ae-a8n]
 *     [--out docs/evidence/<file>.json] [--escape-timeout-ms 8000]
 *
 * Requires the target user's GUI session (fast-user-switch login) —
 * without it runTerminal refuses before anything launches.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runTerminal } from "../run.mjs";
import {
  assertTargetSession,
  consoleAsid,
  consoleUid,
  ensureSharedDir,
  readGuiSession,
  readOffstageStatus,
  targetSessionFrom,
} from "../rules.mjs";

const HERE = resolve(fileURLToPath(import.meta.url), "..");
const DEFAULT_ROOT = "/Users/Shared/ae-a8n";
const FACTS_TIMEOUT_MS = 30_000;
const DEFAULT_ESCAPE_TIMEOUT_MS = 8_000;
const MARKER_PREFIX = "a8n-cq-";

export function parseArgs(argv) {
  const options = {
    user: undefined,
    root: DEFAULT_ROOT,
    out: undefined,
    escapeTimeoutMs: DEFAULT_ESCAPE_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === "--user") {
      options.user = value;
      i += 1;
    } else if (arg === "--root") {
      options.root = resolve(value);
      i += 1;
    } else if (arg === "--out") {
      options.out = resolve(value);
      i += 1;
    } else if (arg === "--escape-timeout-ms") {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`--escape-timeout-ms needs a positive integer, not ${String(value)}`);
      }
      options.escapeTimeoutMs = parsed;
      i += 1;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (options.user === undefined) {
    throw new Error("pass --user <the test user's name>");
  }
  return options;
}

function uidOfUser(user) {
  return Number(
    execFileSync("id", ["-u", user], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim(),
  );
}

/** pids whose full command line contains the marker, or [] when none. */
export function pidsMatching(marker) {
  try {
    const out = execFileSync("pgrep", ["-f", marker], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    // pgrep exits 1 on no match — that IS the measurement: zero survivors.
    return [];
  }
}

/** All processes owned by the target uid — the containment-domain census. */
function censusOfUid(uid) {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,uid=,args="], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .map((line) => line.trim())
      .map((line) => /^(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((match) => match !== null && Number(match[2]) === uid)
      .map((match) => ({ pid: Number(match[1]), args: match[3] }))
      .slice(0, 100);
  } catch {
    return [];
  }
}

/** Newest watchdog verdict written into probe/ at or after `sinceMs`. */
function latestVerdict(probeDir, sinceMs) {
  let best = null;
  for (const name of readdirSync(probeDir)) {
    if (!name.endsWith(".watchdog.json")) {
      continue;
    }
    const path = join(probeDir, name);
    try {
      if (statSync(path).mtimeMs < sinceMs) {
        continue;
      }
      const verdict = JSON.parse(readFileSync(path, "utf-8"));
      if (best === null || statSync(path).mtimeMs > best.mtimeMs) {
        best = { name, mtimeMs: statSync(path).mtimeMs, verdict };
      }
    } catch {
      // A half-written verdict is not evidence; skip it.
    }
  }
  return best;
}

/** Publish a payload into probe/ atomically (same rule as run.mjs). */
function publishPayload(probeDir, sourcePath, name) {
  const staged = join(probeDir, `${name}.${randomUUID()}.tmp`);
  writeFileSync(staged, readFileSync(sourcePath), { mode: 0o644 });
  renameSync(staged, join(probeDir, name));
}

function runScenario(options, targetUid, probeDir, scenario, timeoutMs, token) {
  const payloadArgs =
    scenario === "escape"
      ? ["--scenario", "escape", "--token", token]
      : ["--scenario", "facts"];
  const startedAt = Date.now();
  const exitCode = runTerminal(
    {
      user: options.user,
      root: options.root,
      command: [process.execPath, join(probeDir, "containment-job.mjs"), ...payloadArgs],
      timeoutMs,
    },
    targetUid,
  );
  const verdict = latestVerdict(probeDir, startedAt - 1_000);
  return { scenario, token, exitCode, startedAt, verdict };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targetUid = uidOfUser(options.user);
  const consoleUidValue = consoleUid();
  const username = execFileSync("id", ["-un", String(targetUid)], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  // Same session resolution run.mjs main() performs: offstage sees the
  // session from inside it where launchd refuses the console observer.
  const session = targetSessionFrom(readOffstageStatus(options.user), readGuiSession(targetUid));
  if (session === null) {
    throw new Error(
      `no verifiable session for ${options.user} (uid ${targetUid}); ` +
        "log the account in via fast user switching first",
    );
  }
  assertTargetSession(session, targetUid, consoleUidValue);

  const jobs = join(options.root, "jobs");
  const results = join(options.root, "results");
  const probeDir = join(options.root, "probe");
  for (const dir of [jobs, results, probeDir]) {
    ensureSharedDir(dir, "job");
  }
  publishPayload(probeDir, join(HERE, "containment-job.mjs"), "containment-job.mjs");
  publishPayload(
    probeDir,
    join(HERE, "..", "..", "deadline-watchdog.mjs"),
    "deadline-watchdog.mjs",
  );

  const evidence = {
    probe: "ae-a8n-containment-qualification/1",
    issue: 636,
    recordedAt: new Date().toISOString(),
    host: {
      platform: process.platform,
      release: execFileSync("uname", ["-sr"], { encoding: "utf-8" }).trim(),
    },
    controller: { uid: typeof process.getuid === "function" ? process.getuid() : null },
    target: {
      user: options.user,
      uid: targetUid,
      username,
      session: { uid: session.uid, asid: session.asid, kind: session.kind },
      console: { uid: consoleUidValue, asid: consoleAsid(consoleUidValue) },
    },
    note:
      "pgid containment bounds the process group; a setsid-detached " +
      "descendant escapes the group but remains inside the target uid's " +
      "session — the census and survivor pids below are the measurement " +
      "of that boundary, not an assumed pass.",
    censusBefore: censusOfUid(targetUid),
    scenarios: [],
  };

  // Scenario 1: baseline facts — proves which session the payload ran in.
  evidence.scenarios.push(
    await (async () => {
      try {
        const run = runScenario(options, targetUid, probeDir, "facts", FACTS_TIMEOUT_MS, randomUUID().slice(0, 8));
        return { ...run, verdict: run.verdict?.verdict ?? null, verdictFile: run.verdict?.name ?? null };
      } catch (error) {
        return { scenario: "facts", error: String(error instanceof Error ? error.message : error) };
      }
    })(),
  );

  // Scenario 2: the escape measurement. The token the payload spawned
  // its sleepers under is the same one the host-side pgrep checks.
  const escapeToken = randomUUID().slice(0, 8);
  let escapeRun;
  try {
    escapeRun = runScenario(options, targetUid, probeDir, "escape", options.escapeTimeoutMs, escapeToken);
  } catch (error) {
    escapeRun = { scenario: "escape", error: String(error instanceof Error ? error.message : error) };
  }
  // Host-side survivor check: runTerminal returns after the watchdog
  // verdict, so anything still alive now is a real residual.
  const escapeSurvivors = pidsMatching(`${MARKER_PREFIX}escape-${escapeToken}`);
  const groupSurvivors = pidsMatching(`${MARKER_PREFIX}group-${escapeToken}`);
  for (const pid of [...escapeSurvivors, ...groupSurvivors]) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone — the census below records what remains.
    }
  }
  evidence.scenarios.push({
    ...(escapeRun.error === undefined
      ? { ...escapeRun, verdict: escapeRun.verdict?.verdict ?? null, verdictFile: escapeRun.verdict?.name ?? null }
      : escapeRun),
    escapeToken,
    escapeeSurvivors: escapeSurvivors,
    groupSurvivors,
    survivorUids: escapeSurvivors.map((pid) => {
      try {
        return Number(execFileSync("ps", ["-o", "uid=", "-p", String(pid)], { encoding: "utf-8" }).trim());
      } catch {
        return null;
      }
    }),
  });
  evidence.censusAfter = censusOfUid(targetUid);
  evidence.finishedAt = new Date().toISOString();

  const outPath =
    options.out ??
    join(
      HERE,
      "..",
      "..",
      "docs",
      "evidence",
      `isolated-session-containment-${evidence.recordedAt.replace(/[:.]/g, "-")}.json`,
    );
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpOut = `${outPath}.${process.pid}.tmp`;
  writeFileSync(tmpOut, `${JSON.stringify(evidence, null, 2)}\n`);
  renameSync(tmpOut, outPath);
  process.stdout.write(`[ae-a8n] containment evidence → ${outPath}\n`);
  for (const scenario of evidence.scenarios) {
    process.stdout.write(
      `  ${scenario.scenario}: ${scenario.error ?? `exit ${scenario.exitCode}, verdict ${JSON.stringify(scenario.verdict ?? null)}`}` +
        (scenario.escapeeSurvivors ? `, escapees ${scenario.escapeeSurvivors.length}` : "") +
        "\n",
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`ae-a8n containment qualification refused: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
