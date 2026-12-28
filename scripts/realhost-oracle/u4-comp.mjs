#!/usr/bin/env node
/**
 * U4 disposable-comp scenario for the real-host acceptance lane (#682).
 *
 *   A  launch → app info + disposable comp via the public API →
 *      independent oracle readback (DoScriptFile probe, not the bridge)
 *   B  same real path, response controlled past the deadline →
 *      TimeoutError/UNKNOWN retained, no resend, late result observed,
 *      oracle proves the mutation landed exactly once
 *   C  close → new session root → fresh launch → second disposable
 *      comp via the public API → oracle readback → clean close
 *
 * The oracle (`./probe.mjs` + `./judge.mjs`) observes `app.project`
 * through an AppleScript `DoScriptFile` evaluation that shares neither
 * the bridge's request ids, result files, queueing nor its in-AE
 * dispatcher. It is still the same AE process and the same Apple Event
 * family as the script-invocation transport — that residual is recorded
 * in the report, not hidden.
 *
 * macOS only. Usage:
 *
 *   node scripts/realhost-oracle/u4-comp.mjs \
 *     --package /path/to/installed/@ido-bata/ae-a8n \
 *     --install-dir "/path/to/Adobe After Effects 2027" \
 *     --work-dir /path/to/work \
 *     [--host-script /path/to/prebuilt-host.jsx] \
 *     [--app-path "/path/to/Adobe After Effects 2027.app"]
 *
 * `--host-script` is required for leg B (the `u4.slowComp` injection);
 * without it leg B reports `skipped` and the run is not a U4 pass.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runProbe } from "./probe.mjs";
import { judgeExpectedAddition } from "./judge.mjs";

if (process.platform !== "darwin") {
  console.error("u4-comp: macOS only (probe uses osascript DoScriptFile)");
  process.exit(2);
}

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
}
for (const required of ["package", "install-dir", "work-dir"]) {
  if (args[required] === undefined) {
    console.error(`missing --${required}`);
    process.exit(2);
  }
}

const PKG = args.package;
const INSTALL_DIR = args["install-dir"];
const WORK = args["work-dir"];
const HOST_SCRIPT = args["host-script"];

mkdirSync(WORK, { recursive: true });
const PROBE_DIR = join(WORK, "oracle");
mkdirSync(PROBE_DIR, { recursive: true });

// The .app the probe addresses: explicit --app-path wins, else the one
// After Effects bundle inside the install dir (never the Render Engine).
let APP_PATH = args["app-path"];
if (APP_PATH === undefined) {
  const candidates = readdirSync(INSTALL_DIR)
    .filter((name) => name.endsWith(".app") && /After Effects(?!.*Render)/.test(name))
    .map((name) => join(INSTALL_DIR, name));
  if (candidates.length !== 1) {
    console.error(`cannot resolve the AE .app under ${INSTALL_DIR}: ${JSON.stringify(candidates)}`);
    process.exit(2);
  }
  APP_PATH = candidates[0];
}

const { AfterEffects } = await import(pathToFileURL(join(PKG, "dist/index.js")).href);

const runId = `u4${Date.now().toString(36)}`;
const nameA = `${runId}-a`;
const nameB = `${runId}-b`;
const nameC = `${runId}-c`;
const COMP = { width: 64, height: 64, duration: 1, frameRate: 30 };

const report = {
  schema: "ae-a8n.u4-oracle-report/v1",
  runId,
  startedAt: new Date().toISOString(),
  package: PKG,
  appPath: APP_PATH,
  installDir: INSTALL_DIR,
  hostScript: HOST_SCRIPT ?? null,
  oracleChannel: "osascript DoScriptFile → app.project dump (outside bridge protocol)",
  residualCaveat:
    "probe shares the Apple Event family with the script-invocation transport; it does not share request ids, result files, queueing or the in-AE dispatcher",
  legs: {},
};

const snapshots = [];
const probe = async (label) => {
  const snap = await runProbe({ appPath: APP_PATH, workDir: PROBE_DIR });
  const entry = { label, ...snap };
  snapshots.push(entry);
  return entry;
};
// Snapshots recorded before `snap` — the stale-generation evidence a
// judge may consult. Peeks taken while a leg's own mutation could
// already have landed are after the leg boundary and never priors.
const priorsOf = (snap) => snapshots.slice(0, snapshots.indexOf(snap));

const countName = (snap, name) => snap.items.filter((item) => item.n === name).length;

const leg = (id, data) => {
  report.legs[id] = { at: new Date().toISOString(), ...data };
  console.log(`[${id}] ${JSON.stringify(data).slice(0, 400)}`);
};

const pendingFor = (root) => {
  const outbox = join(root, "outbox");
  if (!existsSync(outbox)) return [];
  return readdirSync(outbox)
    .filter((f) => f.endsWith(".result.json"))
    .map((f) => {
      try {
        const parsed = JSON.parse(readFileSync(join(outbox, f), "utf8"));
        return { file: f, method: parsed.method ?? parsed.request?.method ?? null };
      } catch {
        return { file: f, method: null };
      }
    });
};

// Sessions the run opened, closed on every exit path — a failed leg
// must not leave a real After Effects running.
const openSessions = [];
const closeQuietly = async (ae) => {
  try {
    await ae.close({ unsavedChanges: "discard" });
  } catch { /* already gone or never owned */ }
};

try {
  // ---------- A ----------
  const rootA = join(WORK, "session-a");
  const aeA = await AfterEffects.launch({
    sessionRoot: rootA,
    installDir: INSTALL_DIR,
    hostScript: HOST_SCRIPT,
    ...(HOST_SCRIPT === undefined ? {} : { authorization: { extensionMethods: true } }),
    timeoutMs: 30_000,
    readinessTimeoutMs: 180_000,
  });
  leg("A.launch", { ownership: aeA.ownership()?.kind ?? null });
  openSessions.push(aeA);

  const projectA = await aeA.project();
  const infoA = await projectA.info();
  leg("A.project.info", infoA);

  const s0 = await probe("s0-baseline");
  leg("A.oracle.baseline", { numItems: s0.numItems });

  await projectA.createComp({ name: nameA, ...COMP });
  const s1 = await probe("s1-after-comp-a");
  const judgeA = judgeExpectedAddition({
    before: s0,
    after: s1,
    priorSnapshots: priorsOf(s0),
    expected: { name: nameA, kind: "comp", ...COMP },
  });
  leg("A.oracle.readback", { judge: judgeA.verdict, reasons: judgeA.reasons, nameCount: countName(s1, nameA) });
  if (judgeA.verdict !== "ok") throw new Error(`A oracle refused: ${judgeA.reasons.join("; ")}`);

  // ---------- B ----------
  if (HOST_SCRIPT === undefined) {
    leg("B", { verdict: "skipped", reason: "no --host-script: u4.slowComp injection unavailable" });
  } else {
    const slowMs = 20_000;
    const budgetMs = 3_000;
    const bStart = Date.now();
    let bError = null;
    let bResult = null;
    try {
      bResult = await aeA.call(
        "u4.slowComp",
        { name: nameB, ms: slowMs, ...COMP },
        { timeoutMs: budgetMs },
      );
    } catch (error) {
      bError = error;
    }
    const returnedMs = Date.now() - bStart;
    leg("B.timeout.return", {
      returnedMs,
      budgetMs,
      slowMs,
      errorName: bError?.name ?? null,
      causeName: bError?.cause?.name ?? null,
      elapsedMs: bError?.cause?.elapsedMs ?? bError?.elapsedMs ?? null,
      result: bResult,
    });

    const pend = aeA.pendingRequests().map((p) => ({
      requestId: p.requestId ?? p.id ?? null,
      status: p.status ?? p.state ?? null,
    }));
    leg("B.pending", { pending: pend });

    // Give the in-AE work its full duration plus margin, then observe.
    const waitUntil = Date.now() + slowMs + 15_000;
    while (Date.now() < waitUntil && countName(s1, nameB) === 0) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const peek = await runProbe({ appPath: APP_PATH, workDir: PROBE_DIR });
        snapshots.push({ label: "b-peek", ...peek });
        if (countName(peek, nameB) > 0) break;
      } catch { /* AE busy — probe queues behind the running script */ }
    }
    const s2 = await probe("s2-after-slow-comp-b");
    const judgeB = judgeExpectedAddition({
      before: s1,
      after: s2,
      priorSnapshots: priorsOf(s1),
      expected: { name: nameB, kind: "comp", ...COMP },
    });
    const lateResults = pendingFor(rootA);
    leg("B.oracle.exactlyOnce", {
      judge: judgeB.verdict,
      reasons: judgeB.reasons,
      nameCount: countName(s2, nameB),
      lateResults,
      sessionStillUsable: await aeA.version().then(() => true).catch(() => false),
    });
    if (judgeB.verdict !== "ok") throw new Error(`B oracle refused: ${judgeB.reasons.join("; ")}`);
  }

  // ---------- C ----------
  await aeA.close({ unsavedChanges: "discard" });
  leg("C.close-a", {});

  const rootC = join(WORK, "session-c");
  const aeC = await AfterEffects.launch({
    sessionRoot: rootC,
    installDir: INSTALL_DIR,
    hostScript: HOST_SCRIPT,
    ...(HOST_SCRIPT === undefined ? {} : { authorization: { extensionMethods: true } }),
    timeoutMs: 30_000,
    readinessTimeoutMs: 180_000,
  });
  leg("C.launch", { ownership: aeC.ownership()?.kind ?? null });
  openSessions.push(aeC);

  const projectC = await aeC.project();
  const s3 = await probe("s3-fresh-baseline");
  leg("C.oracle.baseline", { numItems: s3.numItems });

  await projectC.createComp({ name: nameC, ...COMP });
  const s4 = await probe("s4-after-comp-c");
  const judgeC = judgeExpectedAddition({
    before: s3,
    after: s4,
    priorSnapshots: priorsOf(s3),
    expected: { name: nameC, kind: "comp", ...COMP },
  });
  leg("C.oracle.readback", { judge: judgeC.verdict, reasons: judgeC.reasons, nameCount: countName(s4, nameC) });
  if (judgeC.verdict !== "ok") throw new Error(`C oracle refused: ${judgeC.reasons.join("; ")}`);

  await aeC.close({ unsavedChanges: "discard" });
  openSessions.splice(openSessions.indexOf(aeC), 1);
  leg("C.close-c", {});

  report.verdict = "pass";
} catch (error) {
  report.verdict = "fail";
  report.error = { name: error?.name, message: String(error?.message ?? error).slice(0, 500) };
  console.error("FAILED:", report.error);
} finally {
  for (const ae of openSessions.splice(0)) {
    await closeQuietly(ae);
  }
  report.endedAt = new Date().toISOString();
  report.snapshots = snapshots.map((s) => ({
    label: s.label,
    capturedAtMs: s.capturedAtMs,
    receivedAtMs: s.receivedAtMs,
    numItems: s.numItems,
    items: s.items,
  }));
  const out = join(WORK, "u4-report.json");
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`report -> ${out} (${report.verdict})`);
}
