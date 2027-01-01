#!/usr/bin/env node
/**
 * Issue #498 (PoC-D) real-host experiment: transport comparison for the
 * closed-loop control program — script-invocation vs in-AE dispatcher
 * (native-channel is the ae-devtools NativeProbe verification lane and is
 * evaluated separately; see README).
 *
 * Phases (AE 2027 must already be running with the dispatcher active —
 * this probe never launches or quits After Effects):
 *
 *   rtt-si     attach via the default script transport; N timed app.info
 *   rtt-disp   attach via transport "in-ae-dispatcher"; N timed app.info
 *   block <t>  fire a $.sleep(8s) DoScriptFile, then one app.info through
 *              transport <t> (si|disp) while the main thread is busy;
 *              records heartbeat stall (disp) / call outcome
 *   modal <t>  fire an alert() DoScriptFile (blocks until dismissed),
 *              observe stall, dismiss via CGEvent Return to the AE pid,
 *              then verify the next app.info succeeds without restart
 *
 * All Apple Events / session commands go through `launchctl asuser <uid>`.
 * Requires `npm run build`. Evidence JSON goes to --out.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const distIndex = resolve(here, "..", "..", "..", "dist", "index.js");
const distHostProcesses = resolve(here, "..", "..", "..", "dist", "driver", "hosts", "host-processes.js");
const distCensus = resolve(here, "..", "..", "..", "dist", "platform", "darwin", "observe", "window-census.js");

const api = await import(distIndex);
const { psProcesses } = await import(distHostProcesses);
const { windowServerCensus, censusForPid } = await import(distCensus);

const INSTALL_2027_APP ="/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app";
const INSTALL_2027_DIR = "/Applications/Adobe After Effects 2027";
const EXE = join(INSTALL_2027_APP, "Contents", "MacOS", "After Effects");
const SLEEP_MS = 8000;
// $.sleep() semantics on AE 27 proved unreliable in PoC-D run 1 (a $.sleep(8000)
// script held the main thread >4 min). The block uses a wall-clock busy loop
// instead: bounded by Date, no sleep-unit ambiguity.

function fail(message) {
  console.error(`poc-transport-498: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { phase: argv[0], transport: undefined, n: 20, uid: userInfo().uid, out: undefined, channelDir: "/tmp/poc498/channel", helper: "/tmp/poc498/bin/input-post", work: "/tmp/poc498" };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--transport") o.transport = argv[++i];
    else if (a === "--n") o.n = Number(argv[++i]);
    else if (a === "--uid") o.uid = Number(argv[++i]);
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--channel-dir") o.channelDir = argv[++i];
    else if (a === "--helper") o.helper = argv[++i];
    else if (a === "--work") o.work = argv[++i];
    else fail(`unknown argument ${a}`);
  }
  return o;
}

function shFile(command, args, timeoutMs = 10_000) {
  return new Promise((res) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      res({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
const inSession = (uid, cmd, args, t) => shFile("launchctl", ["asuser", String(uid), cmd, ...args], t);
const inSessionSync = (uid, cmd, args, t = 30_000) =>
  execFileSync("launchctl", ["asuser", String(uid), cmd, ...args], { timeout: t, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C", LANG: "C" } });

function aePid() {
  const p = psProcesses().find((x) => x.executable === EXE);
  return p === undefined ? null : { pid: p.pid, startedAt: p.startedAt };
}

async function censusWindows(pid) {
  try {
    const c = windowServerCensus((prog, args) => inSessionSync(OPTIONS.uid, prog, args));
    if (!c.available) return { available: false, count: -1 };
    return { available: true, count: censusForPid(c, pid).windowCount };
  } catch {
    return { available: false, count: -1 };
  }
}

function heartbeat(channelDir) {
  const p = join(channelDir, "state.json");
  try {
    const s = JSON.parse(readFileSync(p, "utf-8"));
    return { lastTick: s.lastTick, ticks: s.ticks, instance: s.instance, ageMs: Date.now() - (s.lastTick ?? 0) };
  } catch {
    return null;
  }
}

function writeJsx(name, body) {
  const dir = join(OPTIONS.work, "staging");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

/** Detached DoScriptFile: returns the child handle info, never awaited here. */
function fireDoScriptFile(uid, jsxPath, tag) {
  const scriptPath = join(OPTIONS.work, `dsf-${tag}.applescript`);
  writeFileSync(
    scriptPath,
    [
      "on run argv",
      "  with timeout of 3600 seconds",
      "    tell application (item 1 of argv)",
      "      «event miscfile» (item 2 of argv)",
      "    end tell",
      "  end timeout",
      "end run",
      "",
    ].join("\n"),
  );
  const started = Date.now();
  const child = execFile(
    "launchctl",
    ["asuser", String(uid), "osascript", scriptPath, INSTALL_2027_APP, jsxPath],
    { timeout: 300_000 },
    () => {},
  );
  child.on("exit", (code) => {
    console.error(`[dsf-${tag}] exited code=${code} after ${Date.now() - started}ms`);
  });
  return { started };
}

async function timedCall(session, tag) {
  const t0 = performance.now();
  try {
    const v = await session.version();
    return { tag, ok: true, ms: Math.round(performance.now() - t0), version: v };
  } catch (error) {
    return { tag, ok: false, ms: Math.round(performance.now() - t0), error: String(error?.message ?? error).slice(0, 300) };
  }
}

async function openSession(transportKind) {
  if (transportKind === "si") {
    return api.AfterEffects.attach({ installDir: INSTALL_2027_DIR });
  }
  if (transportKind === "disp") {
    return api.AfterEffects.attach({
      transport: { kind: "in-ae-dispatcher", channelDir: OPTIONS.channelDir },
    });
  }
  fail(`unknown transport ${transportKind}`);
}

let OPTIONS;

async function phaseRtt(kind) {
  const session = await openSession(kind);
  const rows = [];
  for (let i = 0; i < 3; i += 1) rows.push(await timedCall(session, `warm${i}`));
  for (let i = 0; i < OPTIONS.n; i += 1) rows.push(await timedCall(session, `rtt${i}`));
  const ms = rows.filter((r) => r.ok).map((r) => r.ms).sort((a, b) => a - b);
  const summary = {
    transport: kind,
    ok: rows.filter((r) => r.ok).length,
    total: rows.length,
    p50: ms[Math.floor(ms.length / 2)] ?? null,
    min: ms[0] ?? null,
    max: ms[ms.length - 1] ?? null,
    failures: rows.filter((r) => !r.ok),
  };
  console.log(JSON.stringify({ phase: "rtt", ...summary, rows }, null, 2));
}

async function phaseBlock(kind) {
  const target = aePid();
  if (target === null) fail("no AE 2027 process");
  const jsx = writeJsx("poc498-sleep.jsx", `(function(){ var end=new Date().getTime()+${SLEEP_MS}; while(new Date().getTime()<end){} })();\n`);
  const session = await openSession(kind);
  const hb0 = heartbeat(OPTIONS.channelDir);
  const dsf = fireDoScriptFile(OPTIONS.uid, jsx, "sleep");
  const t0 = Date.now();
  // Let the blocking script engage (~1s into the block).
  await sleep(1500);
  const hbDuring = heartbeat(OPTIONS.channelDir);
  const censusDuring = await censusWindows(target.pid);
  const call = await timedCall(session, "during-block");
  const hbAfter = heartbeat(OPTIONS.channelDir);
  const post = await timedCall(session, "after-block");
  console.log(
    JSON.stringify(
      {
        phase: "block",
        transport: kind,
        pid: target.pid,
        sleepMs: SLEEP_MS,
        dsfStartedAt: dsf.started - t0,
        heartbeatBefore: hb0,
        heartbeatDuring: hbDuring,
        censusDuring,
        callDuringBlock: call,
        heartbeatAfter: hbAfter,
        callAfterBlock: post,
        wallMs: Date.now() - t0,
      },
      null,
      2,
    ),
  );
}

async function phaseModal(kind) {
  const target = aePid();
  if (target === null) fail("no AE 2027 process");
  const jsx = writeJsx("poc498-alert.jsx", 'alert("poc498 modal");\n');
  const hb0 = heartbeat(OPTIONS.channelDir);
  const session = await openSession(kind);
  const census0 = await censusWindows(target.pid);
  const dsf = fireDoScriptFile(OPTIONS.uid, jsx, "alert");
  // Wait for the modal to be up: census window count grows or 4s elapse.
  let modalUp = false;
  for (let i = 0; i < 20; i += 1) {
    await sleep(500);
    const c = await censusWindows(target.pid);
    if (c.available && c.count > census0.count) {
      modalUp = true;
      break;
    }
  }
  const modalAt = Date.now();
  const hbModal = heartbeat(OPTIONS.channelDir);
  // One call with the modal up; expect it to stall or time out.
  const callDuring = await timedCall(session, "during-modal");
  const hbStillModal = heartbeat(OPTIONS.channelDir);
  // Dismiss: Return to the AE pid via CGEventPostToPid.
  const dismiss = await inSession(
    OPTIONS.uid,
    OPTIONS.helper,
    ["to-pid", String(target.pid), "key", "press", "--key", "return"],
    10_000,
  );
  const dismissAt = Date.now();
  // Wait for dismissal: heartbeat resumes or window count drops, max 15s.
  let recovered = false;
  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    const hb = heartbeat(OPTIONS.channelDir);
    const c = await censusWindows(target.pid);
    if (kind === "disp" ? hb !== null && hb.lastTick > (hbModal?.lastTick ?? 0) : c.available && c.count <= census0.count) {
      recovered = true;
      break;
    }
  }
  const post = await timedCall(session, "after-modal");
  console.log(
    JSON.stringify(
      {
        phase: "modal",
        transport: kind,
        pid: target.pid,
        modalUp,
        modalDetectedAfterMs: modalAt - dsf.started,
        heartbeatBefore: hb0,
        heartbeatDuringModal: hbModal,
        heartbeatStillModal: hbStillModal,
        callDuringModal: callDuring,
        dismiss: { code: dismiss.code, stdout: dismiss.stdout.slice(0, 300), stderr: dismiss.stderr.slice(0, 300) },
        modalHeldMs: dismissAt - modalAt,
        recovered,
        callAfterModal: post,
        wallMs: Date.now() - dsf.started,
      },
      null,
      2,
    ),
  );
}

async function main() {
  OPTIONS = parseArgs(process.argv.slice(2));
  if (OPTIONS.phase === undefined) fail("phase required: rtt-si|rtt-disp|block|modal");
  const kind = OPTIONS.phase === "rtt-si" ? "si" : OPTIONS.phase === "rtt-disp" ? "disp" : OPTIONS.transport;
  if (kind !== "si" && kind !== "disp") fail("block/modal need --transport si|disp");
  if (OPTIONS.phase === "rtt-si" || OPTIONS.phase === "rtt-disp") {
    await phaseRtt(kind);
  } else if (OPTIONS.phase === "block") {
    await phaseBlock(kind);
  } else if (OPTIONS.phase === "modal") {
    await phaseModal(kind);
  } else {
    fail(`unknown phase ${OPTIONS.phase}`);
  }
}

main().catch((error) => {
  console.error(`poc-transport-498: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
