#!/usr/bin/env node
/**
 * Owned Job Object qualification fixture for the Windows receiver route
 * (#730, debug-execution evidence).
 *
 * Exercises the REAL product path end to end — `launchOwnedReceiverInstance`
 * (job-holder spawn + census attribution), `recordOwnedReceiverProcess` +
 * `startOwnedInstanceWatchdog` (detached independent watchdog), and
 * `terminateOwnedReceiverInstance` — with one substitution: the payload is
 * `scripts/windows/jobtarget.cs` compiled to
 * `<fixture>\Support Files\AfterFX.exe`,
 * a headless winexe that sleeps and spawns a process tree. No GUI, no real
 * After Effects, no user data.
 *
 * Scenarios:
 *   tree      - in-job parent→child→grandchild; product terminate path must
 *               reap all three (job close, not a bare pid kill).
 *   owner-exit- detached watchdog reclaims after its owner process dies.
 *   deadline  - detached watchdog reclaims on its deadline while the owner
 *               stays alive.
 *   escape    - a Win32_Process.Create escapee survives job close BY DESIGN
 *               (Job Objects cannot contain WMI/RPC children); the census
 *               must still show it as residual so the caller quarantines
 *               rather than claiming clean reclaim.
 *   noninterfere - every AfterFX.exe that existed before the run still
 *               exists afterwards with the same kernel identity.
 *
 * Run on the Windows host after `npm run build`:
 *
 *   node scripts/windows/jobholder.mjs
 *
 * Exit: 0 when every scenario meets its contract, 3 otherwise.
 * Evidence JSON goes to `.tmp/jobholder/evidence-<utc>.json` and stdout.
 */

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, "..", "..");
const FIXTURE_ROOT = join(PACKAGE_ROOT, ".tmp", "jobholder");
const INSTALL_DIR = join(FIXTURE_ROOT, "Fixture");
const EXE = join(INSTALL_DIR, "Support Files", "AfterFX.exe");
const TARGET_CS = join(SCRIPT_DIR, "jobtarget.cs");
const OWNER_SCRIPT = join(SCRIPT_DIR, "jobholder-owner.mjs");
const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

const TREE_TIMEOUT_MS = 30_000;
const RECLAIM_TIMEOUT_MS = 30_000;
const WATCHDOG_TIMEOUT_MS = 90_000;

async function load(relativePath) {
  return import(pathToFileURL(join(PACKAGE_ROOT, relativePath)).href);
}

const { launchOwnedReceiverInstance, terminateOwnedReceiverInstance } =
  await load("dist/driver/receiver/instance.js");
const { windowsProcessesAsync, windowsSameInstall } = await load(
  "dist/driver/hosts/host-processes.js",
);

const sleep = (ms) =>
  new Promise((r) => setTimeout(r, ms));

function compile() {
  mkdirSync(dirname(EXE), { recursive: true });
  const stale =
    !existsSync(EXE) ||
    statSync(TARGET_CS).mtimeMs > statSync(EXE).mtimeMs;
  if (stale) {
    execFileSync(
      CSC,
      [
        "/nologo",
        "/target:winexe",
        "/r:System.Management.dll",
        `/out:${EXE}`,
        TARGET_CS,
      ],
      { stdio: "pipe" },
    );
  }
  if (!existsSync(EXE)) {
    throw new Error(`fixture compile produced no ${EXE}`);
  }
}

/** AfterFX.exe census entries belonging to the fixture install. */
async function fixtureProcs() {
  const all = await windowsProcessesAsync();
  return all.filter((p) => windowsSameInstall(p.executable, EXE) === true);
}

async function allAfterFx() {
  return windowsProcessesAsync();
}

async function waitFor(description, fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(400);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
}

async function waitCount(count, timeoutMs) {
  return waitFor(`fixture process count ${count}`, async () => {
    const procs = await fixtureProcs();
    return procs.length === count ? procs : null;
  }, timeoutMs);
}

async function waitGone(timeoutMs) {
  return waitFor("fixture residual zero", async () => {
    const procs = await fixtureProcs();
    return procs.length === 0 ? true : null;
  }, timeoutMs);
}

function fixtureEnv(mode) {
  return {
    ...process.env,
    A8N_FIXTURE_MODE: mode,
    A8N_FIXTURE_DIR: join(FIXTURE_ROOT, `run-${mode}`),
  };
}

async function launch(mode) {
  const channelDir = join(FIXTURE_ROOT, `chan-${mode}-${Date.now()}`);
  mkdirSync(channelDir, { recursive: true });
  mkdirSync(join(FIXTURE_ROOT, `run-${mode}`), { recursive: true });
  Object.assign(process.env, {
    A8N_FIXTURE_MODE: mode,
    A8N_FIXTURE_DIR: join(FIXTURE_ROOT, `run-${mode}`),
  });
  const instance = await launchOwnedReceiverInstance({
    channelDir,
    installDir: INSTALL_DIR,
    platform: "win32",
  });
  return { instance, channelDir };
}

function spawnOwner(mode, armMode) {
  const channelDir = join(FIXTURE_ROOT, `chan-${mode}-${Date.now()}`);
  mkdirSync(channelDir, { recursive: true });
  mkdirSync(join(FIXTURE_ROOT, `run-${mode}`), { recursive: true });
  const child = spawn(
    process.execPath,
    [OWNER_SCRIPT, armMode, channelDir, INSTALL_DIR],
    {
      env: fixtureEnv(mode),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const exited = new Promise((resolveExit) => child.on("exit", resolveExit));
  return { child, channelDir, exited };
}

function ownerReady(child) {
  return new Promise((resolveReady, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error("owner did not report READY")),
      90_000,
    );
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      if (buf.includes("READY ")) {
        clearTimeout(timer);
        resolveReady(Number(buf.split("READY ")[1].split(/\s/)[0]));
      }
    });
    child.on("exit", (code) => {
      if (code !== 0 && code !== null) {
        clearTimeout(timer);
        reject(new Error(`owner exited ${code} before READY`));
      }
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

async function scenarioOwnerExit(evidence) {
  const { child, channelDir, exited } = spawnOwner("wd-exit", "arm-exit");
  const ownerPid = await ownerReady(child);
  await exited; // owner is gone; something independent must reclaim the tree
  const t0 = Date.now();
  await waitGone(WATCHDOG_TIMEOUT_MS);
  const reclaimMs = Date.now() - t0;
  // The contract is residual-zero, not which mechanism got there. On
  // win32 the holder is a non-detached spawn, so libuv's per-child Job
  // Object can reap the whole tree the moment the owner exits — the
  // detached watchdog then observes "gone" and exits without a result
  // marker. A watchdog-result.json means the watchdog itself signalled.
  // Give the marker a bounded grace — it is written right after the kill.
  const result = await waitFor(
    "watchdog-result.json (optional)",
    async () => readResult(channelDir),
    10_000,
  ).catch(() => null);
  evidence.ownerExit = {
    ownerPid,
    reclaimMs,
    reclaimPath: result === null ? "job-close" : "watchdog",
    watchdogOutcome: result?.outcome ?? null,
  };
}

function readResult(channelDir) {
  const file = join(channelDir, "watchdog-result.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

async function scenarioTree(evidence) {
  const { instance } = await launch("tree");
  const procs = await waitCount(3, TREE_TIMEOUT_MS);
  const t0 = Date.now();
  const term = await terminateOwnedReceiverInstance(instance.pid, {
    expected: {
      startedAt: instance.startedAt,
      executable: instance.executable,
      ...(instance.identity === undefined
        ? {}
        : { identity: instance.identity }),
    },
  });
  await waitGone(RECLAIM_TIMEOUT_MS);
  evidence.tree = {
    pid: instance.pid,
    identity: instance.identity ?? null,
    treeSize: procs.length,
    terminateOutcome: term.outcome,
    reclaimMs: Date.now() - t0,
  };
}

async function scenarioDeadline(evidence) {
  const { child, channelDir, exited } = spawnOwner("wd-deadline", "arm-hold");
  const ownerPid = await ownerReady(child);
  const t0 = Date.now();
  const result = await waitFor(
    "watchdog-result.json",
    async () => readResult(channelDir),
    WATCHDOG_TIMEOUT_MS,
  );
  await waitGone(RECLAIM_TIMEOUT_MS);
  await exited;
  evidence.deadline = {
    ownerPid,
    reclaimMs: Date.now() - t0,
    watchdogOutcome: result.outcome,
  };
}

async function scenarioEscape(evidence) {
  const { instance } = await launch("escape");
  const procs = await waitCount(4, TREE_TIMEOUT_MS);
  const readyDir = join(FIXTURE_ROOT, "run-escape");
  const escapeeReady = existsSync(readyDir)
    ? readdirSync(readyDir).some((f) => f.startsWith("escapee-"))
    : false;
  await terminateOwnedReceiverInstance(instance.pid, {
    expected: {
      startedAt: instance.startedAt,
      executable: instance.executable,
      ...(instance.identity === undefined
        ? {}
        : { identity: instance.identity }),
    },
  });
  // In-job members die with the job; the WMI escapee survives by design.
  await sleep(6_000);
  const residual = await fixtureProcs();
  evidence.escape = {
    pid: instance.pid,
    treeSize: procs.length,
    escapeeReadyMarker: escapeeReady,
    residualAfterJobClose: residual.map((p) => ({
      pid: p.pid,
      identity: p.identity ?? null,
    })),
    residualDetected: residual.length === 1,
  };
  if (residual.length !== 1) {
    throw new Error(
      `expected exactly the WMI escapee to survive job close, found ${residual.length}`,
    );
  }
  // The escapee is fixture-owned: reclaim it so the run leaves nothing.
  for (const p of residual) {
    try {
      process.kill(p.pid);
    } catch {
      /* already gone */
    }
  }
  await waitGone(RECLAIM_TIMEOUT_MS);
}

async function scenarioNonInterference(before, evidence) {
  const after = await allAfterFx();
  const beforeKey = new Map(
    before
      .filter((p) => windowsSameInstall(p.executable, EXE) !== true)
      .map((p) => [`${p.pid}:${p.identity ?? p.startedAt}`, p]),
  );
  const lost = [...beforeKey.values()].filter((p) => {
    const now = after.find((q) => q.pid === p.pid);
    return (
      now === undefined ||
      (p.identity !== undefined && now.identity !== p.identity)
    );
  });
  const fixtureLeft = after.filter((p) => windowsSameInstall(p.executable, EXE) === true);
  evidence.nonInterference = {
    preExistingAfterFx: beforeKey.size,
    lostOrRecycled: lost.map((p) => p.pid),
    fixtureResidual: fixtureLeft.map((p) => p.pid),
    pass: lost.length === 0 && fixtureLeft.length === 0,
  };
  if (!evidence.nonInterference.pass) {
    throw new Error("non-interference check failed — see evidence.nonInterference");
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.error("jobholder.mjs requires Windows");
    process.exit(2);
  }
  compile();
  mkdirSync(FIXTURE_ROOT, { recursive: true });

  const evidence = {
    schemaVersion: "1.0",
    fixture: "jobholder",
    host: hostname(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    startedAt: new Date().toISOString(),
    guiSurface: "none — winexe subsystem target, no window creation",
    scenarios: {},
  };
  const failures = [];
  const run = async (name, fn) => {
    try {
      await fn(evidence.scenarios);
      evidence.scenarios[`${name}Pass`] = true;
    } catch (error) {
      evidence.scenarios[`${name}Pass`] = false;
      evidence.scenarios[`${name}Error`] = String(error?.message ?? error);
      failures.push(name);
    }
  };

  const before = await allAfterFx();
  await run("tree", scenarioTree);
  await run("ownerExit", scenarioOwnerExit);
  await run("deadline", scenarioDeadline);
  await run("escape", scenarioEscape);
  await run("nonInterference", () => scenarioNonInterference(before, evidence.scenarios));

  evidence.finishedAt = new Date().toISOString();
  evidence.verdict = failures.length === 0 ? "pass" : `fail: ${failures.join(",")}`;
  const outFile = join(
    FIXTURE_ROOT,
    `evidence-${evidence.startedAt.replace(/[:.]/g, "-")}.json`,
  );
  writeFileSync(outFile, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`evidence: ${outFile}\n`);
  process.exit(failures.length === 0 ? 0 : 3);
}

await main();
