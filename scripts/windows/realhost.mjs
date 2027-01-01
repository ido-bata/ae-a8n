#!/usr/bin/env node
/**
 * Real-host qualification driver for the owned in-AE receiver route on
 * Windows (#729 install + #730 owned Job Object + #761 transport).
 *
 * Drives the PUBLIC product path end to end against the real
 * AfterFX.exe installed at AE 2026 (`aeInstallDir` pinned so the
 * user's own AE install is never the launch target):
 *
 *   AfterEffects.launch({ transport: InAeReceiverTransport({
 *     ownedInstance: true, pluginArtifact, ownedWatchdog }) })
 *
 * then version()/project() round-trips, close() reclaim, and a second
 * launch as the "next job" proof. The detached owned watchdog carries a
 * bounded deadline so a hung host is still reclaimed.
 *
 * Preconditions (all verified by the caller, recorded in evidence):
 *   - A8NReceiver.aex installed into the pinned install's Plug-ins dir
 *     by receiver/install-windows.ps1 (verify passes).
 *   - `npm run build` done in this worktree.
 *
 * Usage:
 *   node scripts/windows/realhost.mjs [--deadline-ms 600000] [--jobs 2]
 *
 * Exit: 0 pass, 3 fail, 2 usage/precondition. Evidence JSON goes to
 * `.tmp/realhost/evidence-<utc>.json` and stdout.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, "..", "..");
const OUT_ROOT = join(PACKAGE_ROOT, ".tmp", "realhost");

const AE_INSTALL_DIR = "C:\\Users\\rebui\\app\\Adobe After Effects 2026";
const AE_EXE = join(AE_INSTALL_DIR, "Support Files", "AfterFX.exe");
const PLUGIN_ARTIFACT = join(
  PACKAGE_ROOT,
  "receiver",
  "build",
  "A8NReceiver.artifact.json",
);
const RECLAIM_TIMEOUT_MS = 120_000;

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DEADLINE_MS = Number(opt("deadline-ms", "600000"));
const JOBS = Number(opt("jobs", "2"));
// --deadline-probe: after launch, do NOT close — let the owned watchdog
// deadline fire and prove independent reclaim of the real AE tree.
const DEADLINE_PROBE = args.includes("--deadline-probe");
// --standin: run a plain (non-job) AfterFX.exe as a "pre-existing AE"
// and prove the owned route never touches it. Defaults to the target
// install; --standin-install <dir> picks another install's AfterFX.exe
// (e.g. the user's own version).
const STANDIN = args.includes("--standin");
const STANDIN_INSTALL = opt("standin-install", AE_INSTALL_DIR);
const STANDIN_EXE = join(STANDIN_INSTALL, "Support Files", "AfterFX.exe");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function load(relativePath) {
  return import(pathToFileURL(join(PACKAGE_ROOT, relativePath)).href);
}

const { AfterEffects } = await load("dist/api/index.js");
const { InAeReceiverTransport } = await load(
  "dist/driver/receiver/transport.js",
);
const { windowsProcessesAsync, windowsSameInstall } = await load(
  "dist/driver/hosts/host-processes.js",
);

async function aeProcs() {
  const all = await windowsProcessesAsync();
  return all.filter((p) => windowsSameInstall(p.executable, AE_EXE) === true);
}

async function standinProcs() {
  const all = await windowsProcessesAsync();
  return all.filter(
    (p) => windowsSameInstall(p.executable, STANDIN_EXE) === true,
  );
}

async function allAe() {
  return windowsProcessesAsync();
}

async function waitGone(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await aeProcs()).length === 0) return true;
    await sleep(1000);
  }
  return false;
}

function makeTransport(jobIndex) {
  const channelDir = join(OUT_ROOT, `chan-job${jobIndex}-${Date.now()}`);
  mkdirSync(channelDir, { recursive: true });
  return new InAeReceiverTransport({
    channelDir,
    ownedInstance: true,
    aeInstallDir: AE_INSTALL_DIR,
    pluginArtifact: PLUGIN_ARTIFACT,
    ownedWatchdog: { deadlineMs: DEADLINE_MS },
  });
}

async function runJob(evidence, index) {
  // Monotonic clock for every elapsed measurement: Date.now() can step
  // and would corrupt the deadline-bound proof (#730 audit).
  const mono0 = performance.now();
  const t0 = Date.now();
  const transport = makeTransport(index);
  const ae = await AfterEffects.launch({
    transport,
    timeoutMs: 180_000,
  });
  const launchMs = Date.now() - t0;
  const launchMonoMs = performance.now() - mono0;
  const info = ae.info();
  const t1 = Date.now();
  const version = await ae.version();
  const roundTripMs = Date.now() - t1;
  const project = await ae.project();
  const projectInfo =
    typeof project.info === "function" ? await project.info() : null;

  // Exception continuation: a host-side failure must not kill the
  // session — the next round trip still answers.
  let exceptionThrew = false;
  try {
    await ae.openProject("Z:\\a8n-no-such-dir\\nope.aep", {
      timeoutMs: 30_000,
    });
  } catch {
    exceptionThrew = true;
  }
  const afterError = await ae.version();

  const owned = transport.ownedProcess?.() ?? null;
  const closeT0 = Date.now();
  let probeReclaimMs = null;
  if (DEADLINE_PROBE) {
    // Do NOT close: the armed watchdog's deadline is the only reclaimer.
    // Poll until the owned tree is actually gone and stamp WHEN it
    // happened on the monotonic clock — the evidence must show the
    // reclaim landed at the deadline, not merely that it happened.
    const probeDeadline = performance.now() + DEADLINE_MS + 180_000;
    while (performance.now() < probeDeadline) {
      if ((await aeProcs()).length === 0) {
        probeReclaimMs = Math.round(
          performance.now() - mono0 - launchMonoMs,
        );
        break;
      }
      await sleep(2_000);
    }
  } else {
    await ae.close();
  }
  const closeMs = Date.now() - closeT0;
  const gone = await waitGone(RECLAIM_TIMEOUT_MS);
  evidence[`job${index}`] = {
    launchMs,
    aeVersion: info.version,
    aeBuild: info.build ?? null,
    roundTripMs,
    version,
    projectInfo,
    exceptionThrew,
    versionAfterError: afterError,
    deadlineProbe: DEADLINE_PROBE,
    deadlineMs: DEADLINE_MS,
    // Elapsed monotonic ms from watchdog-arm (launch return) until the
    // owned tree was observed gone; null when the probe never saw it.
    probeReclaimMs,
    ownedPid: owned?.pid ?? null,
    ownedIdentity: owned?.identity ?? null,
    closeMs,
    residualZero: gone,
    residualAfterClose: (await aeProcs()).map((p) => p.pid),
  };
  if (!gone) {
    throw new Error(`job${index}: owned AfterFX.exe still present after close`);
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.error("realhost.mjs requires Windows");
    process.exit(2);
  }
  if (!existsSync(AE_EXE)) {
    console.error(`precondition failed: no AfterFX.exe at ${AE_EXE}`);
    process.exit(2);
  }
  if (!existsSync(PLUGIN_ARTIFACT)) {
    console.error(`precondition failed: no artifact manifest at ${PLUGIN_ARTIFACT}`);
    process.exit(2);
  }
  mkdirSync(OUT_ROOT, { recursive: true });

  const evidence = {
    schemaVersion: "1.0",
    fixture: "realhost-owned-receiver",
    host: hostname(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    aeInstallDir: AE_INSTALL_DIR,
    pluginArtifact: PLUGIN_ARTIFACT,
    watchdogDeadlineMs: DEADLINE_MS,
    jobs: JOBS,
    startedAt: new Date().toISOString(),
    scenarios: {},
  };
  const failures = [];

  // Optional stand-in "user AE": a plain AfterFX.exe outside every job,
  // with no receiver channel env — the plug-in stays inert. It plays the
  // role of a pre-existing instance the owned route must never disturb.
  let standin = null;
  if (STANDIN) {
    if (!existsSync(STANDIN_EXE)) {
      console.error(`precondition failed: no stand-in AfterFX.exe at ${STANDIN_EXE}`);
      process.exit(2);
    }
    standin = spawn(STANDIN_EXE, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    standin.unref();
    evidence.standin = { pid: standin.pid ?? null };
    // Wait for the census to see it, then let it settle.
    const settleDeadline = Date.now() + 120_000;
    while (Date.now() < settleDeadline) {
      const found = (await standinProcs()).find((p) => p.pid === standin.pid);
      if (found !== undefined) {
        evidence.standin.identity = found.identity ?? null;
        evidence.standin.startedAt = found.startedAt ?? null;
        break;
      }
      await sleep(1000);
    }
    await sleep(20_000);
  }

  const beforeAll = await allAe();
  const beforeTarget = await aeProcs();
  evidence.preExisting = {
    allAfterFx: beforeAll.map((p) => ({ pid: p.pid, identity: p.identity ?? null })),
    targetInstall: beforeTarget.map((p) => ({ pid: p.pid, identity: p.identity ?? null })),
  };

  for (let i = 1; i <= JOBS; i++) {
    try {
      await runJob(evidence.scenarios, i);
      evidence.scenarios[`job${i}Pass`] = true;
    } catch (error) {
      evidence.scenarios[`job${i}Pass`] = false;
      evidence.scenarios[`job${i}Error`] = String(error?.message ?? error);
      failures.push(`job${i}`);
      // A failed job may leave an owned instance: try one bounded reclaim
      // before declaring, so evidence records the true residual.
      await waitGone(RECLAIM_TIMEOUT_MS);
    }
  }

  // Stand-in survival: same pid, same kernel identity, still running.
  if (standin !== null) {
    const now = await standinProcs();
    const me = now.find((p) => p.pid === standin.pid);
    const expectedIdentity = evidence.standin.identity;
    evidence.standInSurvival = {
      alive: me !== undefined,
      identitySame:
        me !== undefined &&
        (expectedIdentity === null || me.identity === expectedIdentity),
      identity: me?.identity ?? null,
    };
    if (!evidence.standInSurvival.alive || !evidence.standInSurvival.identitySame) {
      failures.push("standInSurvival");
    }
    // Reclaim our own stand-in: it is a test process we spawned.
    try {
      process.kill(standin.pid);
    } catch {
      /* already gone */
    }
    const goneDeadline = Date.now() + RECLAIM_TIMEOUT_MS;
    let standinGone = false;
    while (Date.now() < goneDeadline) {
      if (!(await standinProcs()).some((p) => p.pid === standin.pid)) {
        standinGone = true;
        break;
      }
      await sleep(1000);
    }
    evidence.standInSurvival.reclaimed = standinGone;
    if (!standinGone) failures.push("standInReclaim");
  }

  const afterAll = await allAe();
  const beforeKey = new Map(
    beforeAll.map((p) => [`${p.pid}:${p.identity ?? ""}`, p]),
  );
  const standinPid = standin?.pid ?? -1;
  const lost = beforeAll.filter((p) => {
    if (p.pid === standinPid) return false; // reclaimed intentionally above
    const now = afterAll.find((q) => q.pid === p.pid);
    return (
      now === undefined ||
      (p.identity !== undefined && now.identity !== p.identity)
    );
  });
  const targetLeft = afterAll.filter(
    (p) => windowsSameInstall(p.executable, AE_EXE) === true,
  );
  evidence.nonInterference = {
    preExistingAfterFx: beforeKey.size,
    lostOrRecycled: lost.map((p) => p.pid),
    targetResidual: targetLeft.map((p) => p.pid),
    pass: lost.length === 0 && targetLeft.length === 0,
  };
  if (!evidence.nonInterference.pass) {
    failures.push("nonInterference");
  }

  evidence.finishedAt = new Date().toISOString();
  evidence.verdict = failures.length === 0 ? "pass" : `fail: ${failures.join(",")}`;
  const outFile = join(
    OUT_ROOT,
    `evidence-${evidence.startedAt.replace(/[:.]/g, "-")}.json`,
  );
  writeFileSync(outFile, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`evidence: ${outFile}\n`);
  process.exit(failures.length === 0 ? 0 : 3);
}

await main();
