#!/usr/bin/env node
/**
 * Real-host no-resend proof for the owned in-AE receiver route on
 * Windows (#730 + #761): an in-flight job whose host dies mid-script
 * must run exactly once — never re-executed — while the next job on a
 * fresh owned instance still succeeds.
 *
 * Oracle is independent of the transport: an extension method
 * (`a8nmarker.run`) appends one line to a marker file INSIDE After
 * Effects, then sleeps. Session A invokes it with a short caller
 * deadline; the job is claimed, writes its marker line, and is still
 * sleeping when the quarantine auto-stop kills the owned AE. Session B
 * launches a new owned instance and runs a second marker job. Pass
 * requires the marker to contain job1 exactly once and job2 exactly
 * once — any resend of the killed job would add a second job1 line.
 *
 *   node scripts/windows/nonresend.mjs [--deadline-ms 600000]
 *
 * Exit: 0 pass, 3 fail, 2 usage/precondition. Evidence JSON goes to
 * `.tmp/realhost/evidence-nonresend-<utc>.json` and stdout.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, "..", "..");
const OUT_ROOT = join(PACKAGE_ROOT, ".tmp", "realhost");

const AE_INSTALL_DIR = "C:\\Users\\rebui\\app\\Adobe After Effects 2026";
const AE_EXE = join(AE_INSTALL_DIR, "Support Files", "AfterFX.exe");
const PLUGIN_ARTIFACT = join(
  PACKAGE_ROOT,
  "..",
  "760",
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

// Shrunk product knobs: the caller deadline is 8 s, the job may drop
// 3 s past expiry, and the owned instance is stopped 2 s into
// quarantine — the whole kill lands ~15 s after publish instead of
// the production minutes-scale bounds.
const CALL_TIMEOUT_MS = 8_000;
const JOB_SLEEP_MS = 60_000;
const IN_FLIGHT_DROP_GRACE_MS = 3_000;
const OWNED_STOP_GRACE_MS = 2_000;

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

function markerLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function makeTransport(tag) {
  const channelDir = join(OUT_ROOT, `chan-nonresend-${tag}-${Date.now()}`);
  mkdirSync(channelDir, { recursive: true });
  return new InAeReceiverTransport({
    channelDir,
    ownedInstance: true,
    aeInstallDir: AE_INSTALL_DIR,
    pluginArtifact: PLUGIN_ARTIFACT,
    inFlightDropGraceMs: IN_FLIGHT_DROP_GRACE_MS,
    ownedStopGraceMs: OWNED_STOP_GRACE_MS,
    ownedWatchdog: { deadlineMs: DEADLINE_MS },
  });
}

async function buildHostScript(workDir) {
  const modulePath = join(workDir, "a8nmarker.mjs");
  const outPath = join(workDir, "a8nmarker-host.jsx");
  writeFileSync(
    modulePath,
    `export default {
  name: "a8nmarker",
  version: "1.0.0",
  methods: [
    {
      name: "a8nmarker.run",
      source: String.raw\`function (params) {
        var f = new File(params.path);
        f.open("a");
        f.writeln("RUN " + params.tag + " " + new Date().getTime());
        f.close();
        $.sleep(typeof params.sleepMs === "number" ? params.sleepMs : 0);
        return "done:" + params.tag;
      }\`,
    },
  ],
};
`,
  );
  const built = spawnSync(
    process.execPath,
    [
      join(PACKAGE_ROOT, "dist", "cli.js"),
      "extension",
      "build",
      "--extension",
      modulePath,
      "--out",
      outPath,
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0 || !existsSync(outPath)) {
    throw new Error(
      `extension build failed: ${built.stderr || built.stdout || built.status}`,
    );
  }
  return outPath;
}

async function main() {
  if (process.platform !== "win32") {
    console.error("nonresend.mjs requires Windows");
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
  const workDir = join(OUT_ROOT, `nonresend-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  const markerPath = join(workDir, "marker.txt");
  // ExtendScript File() wants forward slashes on Windows.
  const esMarkerPath = markerPath.replace(/\\/g, "/");

  const hostScript = await buildHostScript(workDir);

  const evidence = {
    schemaVersion: "1.0",
    fixture: "realhost-nonresend",
    host: hostname(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    aeInstallDir: AE_INSTALL_DIR,
    pluginArtifact: PLUGIN_ARTIFACT,
    hostScript,
    markerPath,
    callTimeoutMs: CALL_TIMEOUT_MS,
    jobSleepMs: JOB_SLEEP_MS,
    inFlightDropGraceMs: IN_FLIGHT_DROP_GRACE_MS,
    ownedStopGraceMs: OWNED_STOP_GRACE_MS,
    watchdogDeadlineMs: DEADLINE_MS,
    startedAt: new Date().toISOString(),
    scenarios: {},
  };
  const failures = [];

  const beforeAll = await allAe();
  evidence.preExisting = {
    allAfterFx: beforeAll.map((p) => ({ pid: p.pid, identity: p.identity ?? null })),
  };

  // Session A: the killed mid-flight job.
  const transportA = makeTransport("a");
  const t0 = Date.now();
  const aeA = await AfterEffects.launch({
    transport: transportA,
    hostScript,
    authorization: { extensionMethods: ["a8nmarker.run"] },
    timeoutMs: 180_000,
  });
  evidence.scenarios.launchAms = Date.now() - t0;
  evidence.scenarios.extensionMethods = [...aeA.extensionMethods()];

  let callError = null;
  let callReturned = null;
  try {
    callReturned = await aeA.call(
      "a8nmarker.run",
      { path: esMarkerPath, tag: "job1", sleepMs: JOB_SLEEP_MS },
      { timeoutMs: CALL_TIMEOUT_MS },
    );
  } catch (error) {
    callError = String(error?.message ?? error);
  }
  const linesAfterKillRequest = markerLines(markerPath);
  evidence.scenarios.sessionA = {
    callReturned,
    callError,
    markerLinesAtTimeout: linesAfterKillRequest,
  };
  if (callReturned !== null) {
    failures.push("sessionA-call-returned");
  }
  if (linesAfterKillRequest.filter((l) => l.startsWith("RUN job1")).length !== 1) {
    failures.push("sessionA-marker-count");
  }

  // The quarantine auto-stop must reclaim the owned tree without any
  // caller action — this is the independent-reclaim leg.
  const goneA = await waitGone(RECLAIM_TIMEOUT_MS);
  evidence.scenarios.sessionA.residualZero = goneA;
  evidence.scenarios.sessionA.reclaimMs = Date.now() - t0;
  if (!goneA) failures.push("sessionA-residual");

  // Give any hypothetical resend a chance to land, then re-check the
  // oracle: still exactly one job1 line and nothing else.
  await sleep(10_000);
  const linesSettled = markerLines(markerPath);
  evidence.scenarios.markerAfterSettle = linesSettled;
  if (linesSettled.filter((l) => l.startsWith("RUN job1")).length !== 1) {
    failures.push("nonresend-violation");
  }

  // Session B: next job on a fresh owned instance must succeed, and
  // job1 must still appear exactly once.
  const transportB = makeTransport("b");
  const t1 = Date.now();
  const aeB = await AfterEffects.launch({
    transport: transportB,
    hostScript,
    authorization: { extensionMethods: ["a8nmarker.run"] },
    timeoutMs: 180_000,
  });
  evidence.scenarios.launchBms = Date.now() - t1;
  const versionB = await aeB.version();
  const callB = await aeB.call("a8nmarker.run", {
    path: esMarkerPath,
    tag: "job2",
    sleepMs: 0,
  });
  await aeB.close();
  const goneB = await waitGone(RECLAIM_TIMEOUT_MS);
  evidence.scenarios.sessionB = {
    version: versionB,
    callReturned: callB,
    residualZero: goneB,
  };
  if (callB !== "done:job2" || !goneB) {
    failures.push("sessionB");
  }

  const finalLines = markerLines(markerPath);
  evidence.markerFinal = finalLines;
  const count = (tag) =>
    finalLines.filter((l) => l.startsWith(`RUN ${tag} `)).length;
  evidence.scenarios.executionCounts = {
    job1: count("job1"),
    job2: count("job2"),
  };
  if (count("job1") !== 1 || count("job2") !== 1) {
    failures.push("execution-counts");
  }

  const afterAll = await allAe();
  const beforeKey = new Map(
    beforeAll.map((p) => [`${p.pid}:${p.identity ?? ""}`, p]),
  );
  const lost = beforeAll.filter((p) => {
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
    `evidence-nonresend-${evidence.startedAt.replace(/[:.]/g, "-")}.json`,
  );
  writeFileSync(outFile, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`evidence: ${outFile}\n`);
  process.exit(failures.length === 0 ? 0 : 3);
}

await main();
