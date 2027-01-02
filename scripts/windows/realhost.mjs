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
 *   - Pin A8N_ACCEPTANCE_INSTALL_DIR to the approved target install.
 * Usage:
 *   node scripts/windows/realhost.mjs [--deadline-ms 600000] [--jobs 2]
 *
 * Exit: 0 pass, 3 fail, 2 usage/precondition. Evidence JSON goes to
 * `.tmp/realhost/evidence-<utc>.json` and stdout.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, "..", "..");
const OUT_ROOT = join(PACKAGE_ROOT, ".tmp", "realhost");

const AE_INSTALL_DIR = process.env.A8N_ACCEPTANCE_INSTALL_DIR;
if (!AE_INSTALL_DIR) throw new Error("pin A8N_ACCEPTANCE_INSTALL_DIR before acceptance");
const AE_EXE = join(AE_INSTALL_DIR, "Support Files", "AfterFX.exe");
const PLUGIN_ARTIFACT = join(
  PACKAGE_ROOT,
  "receiver",
  "build",
  "A8NReceiver.artifact.json",
);
const RECLAIM_TIMEOUT_MS = 120_000;

const args = process.argv.slice(2);
if (args.includes("--standin") || args.includes("--standin-install")) {
  throw new Error("unmanaged stand-ins are unsupported; use the synthetic job fixture");
}
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DEADLINE_MS = Number(opt("deadline-ms", "600000"));
const JOBS = Number(opt("jobs", "2"));
// --deadline-probe: after launch, do NOT close — let the owned watchdog
// deadline fire and prove independent reclaim of the real AE tree.
const DEADLINE_PROBE = args.includes("--deadline-probe");
if (!Number.isSafeInteger(JOBS) || JOBS < 1 || !Number.isSafeInteger(DEADLINE_MS) || DEADLINE_MS < 1) {
  throw new Error("jobs and deadline-ms must be positive integers");
}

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
  return all.filter((p) => windowsSameInstall(p.executable, AE_EXE) !== false);
}


async function allAe() {
  return windowsProcessesAsync();
}

async function waitGone(timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if ((await aeProcs()).length === 0) return true;
    await sleep(1000);
  }
  return false;
}

function absent(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function makeTransport(jobIndex) {
  const channelDir = join(OUT_ROOT, `chan-job${jobIndex}-${Date.now()}`);
  mkdirSync(channelDir, { recursive: true });
  const transport = new InAeReceiverTransport({
    channelDir,
    ownedInstance: true,
    aeInstallDir: AE_INSTALL_DIR,
    pluginArtifact: PLUGIN_ARTIFACT,
    ownedWatchdog: { deadlineMs: DEADLINE_MS },
  });
  return { transport, channelDir };
}

async function runJob(evidence, index) {
  // Monotonic clock for every elapsed measurement: Date.now() can step
  // and would corrupt the deadline-bound proof (#730 audit).
  const mono0 = performance.now();
  const { transport, channelDir } = makeTransport(index);
  const ae = await AfterEffects.launch({
    transport,
    timeoutMs: 180_000,
  });
  const launchMs = performance.now() - mono0;
  const info = ae.info();
  const t1 = performance.now();
  const version = await ae.version();
  const roundTripMs = performance.now() - t1;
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
  const watchdog = transport.ownedWatchdog();
  const root = (await aeProcs()).find((p) => p.pid === owned?.pid && p.identity === owned?.identity);
  if (!root?.parentPid || !root.identity || !watchdog?.pid || !Number.isFinite(watchdog.armedAtMonoMs)) {
    await ae.close();
    throw new Error("missing attributed root, holder, or watchdog evidence");
  }
  const closeT0 = performance.now();
  let probeReclaimMs = null;
  let result = null;
  const resultPath = join(channelDir, "watchdog-result.json");
  if (DEADLINE_PROBE) {
    // Observe before close: disappearance without a matching watchdog
    // result could just be a crash. Timestamp the observation, not the kill.
    const probeDeadline = watchdog.armedAtMonoMs + DEADLINE_MS + RECLAIM_TIMEOUT_MS;
    while (performance.now() < probeDeadline) {
      if (existsSync(resultPath) && absent(root.parentPid) && absent(watchdog.pid) &&
          (await aeProcs()).length === 0) {
        result = JSON.parse(readFileSync(resultPath, "utf8"));
        probeReclaimMs = performance.now() - watchdog.armedAtMonoMs;
        break;
      }
      await sleep(250);
    }
  }
  const closeStart = performance.now();
  let closeError = null;
  try {
    await ae.close();
  } catch (error) {
    // In deadline-probe mode the watchdog has already reclaimed the owned
    // tree, so the session's quit has no one to answer it — the honest
    // UNKNOWN is expected evidence, not a job failure.
    if (!DEADLINE_PROBE) throw error;
    closeError = String(error?.message ?? error);
  }
  if (DEADLINE_PROBE) {
    // Stop the driver's own lease renewal and release the channel lease so
    // the residual check measures the reclaimed host, not our bookkeeping.
    try {
      await transport.disconnect();
    } catch {
      // Best-effort: an unreleased lease still expires on its own TTL.
    }
  }
  const closeMs = performance.now() - closeStart;
  const limit = closeStart + RECLAIM_TIMEOUT_MS;
  while (performance.now() < limit && (!absent(root.parentPid) || !absent(watchdog.pid))) {
    await sleep(250);
  }
  const residual = await aeProcs();
  const holderGone = absent(root.parentPid);
  const watchdogGone = absent(watchdog.pid);
  const leaseGone = !existsSync(join(channelDir, "lease.json"));
  const quarantined = existsSync(join(channelDir, "watchdog-quarantine.json"));
  const gone = !residual.length && holderGone && watchdogGone && leaseGone && !quarantined;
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
    closeError,
    observationFromLaunchMs: performance.now() - mono0,
    probeStartFromArmMs: closeT0 - watchdog.armedAtMonoMs,
    probeReclaimMs,
    watchdogResult: result,
    holderPid: root.parentPid,
    watchdogPid: watchdog.pid,
    holderGone, watchdogGone, leaseGone, quarantined,
    ownedPid: owned?.pid ?? null,
    ownedIdentity: owned?.identity ?? null,
    closeMs,
    observedResourcesCleared: gone,
    residualAfterClose: residual.map((p) => p.pid),
  };
  if (DEADLINE_PROBE && (result?.pid !== root.pid || result?.outcome !== "terminated" ||
      probeReclaimMs === null || probeReclaimMs < DEADLINE_MS ||
      probeReclaimMs > DEADLINE_MS + RECLAIM_TIMEOUT_MS)) {
    throw new Error(`job${index}: independent deadline reclaim not proven`);
  }
  if (!gone) {
    throw new Error(`job${index}: observed resources not cleared after close`);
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
    schemaVersion: "2.0",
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
      break;
    }
  }


  const afterAll = await allAe();
  const beforeKey = new Map(
    beforeAll.map((p) => [`${p.pid}:${p.identity ?? ""}`, p]),
  );
  const lost = beforeAll.filter((p) => {
    const now = afterAll.find((q) => q.pid === p.pid);
    return (
      now === undefined ||
      p.identity === undefined || now.identity !== p.identity
    );
  });
  const targetLeft = afterAll.filter(
    (p) => windowsSameInstall(p.executable, AE_EXE) !== false,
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
