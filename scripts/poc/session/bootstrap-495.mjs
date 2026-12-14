#!/usr/bin/env node
/**
 * Issue #495 (PoC-B) real-host experiment: does the macOS `vmmap`
 * Scripting.plugin map signal bound the safe window for the first
 * `DoScriptFile`, and which independent readiness signals line up with it?
 *
 * This is a real-host experiment, not a shipped feature. It launches ONE
 * After Effects instance of the given install through LaunchServices
 * (`open`), polls process existence / vmmap plugin state / WindowServer
 * census, fires a bounded number of `DoScriptFile` probes at controlled
 * offsets around the first "loaded" observation, then quits the instance
 * it started.
 *
 * Session handling: this probe may run from a Background session. Every
 * command that must land in the console user's Aqua session — `open`,
 * `osascript`, the python3 window census — is routed through
 * `launchctl asuser <uid>` (same mechanism `runInSession` documents).
 * `vmmap` and `ps` are same-uid process inspections and run directly;
 * a vmmap that cannot inspect reports "unknown", which is itself data.
 *
 * Safety contract (same as poc-boot-attribution):
 *   - refuses to run while the target install already has a live
 *     After Effects process — this script never attaches to or disturbs an
 *     instance it did not start;
 *   - every probe result (success, -1708 trust refusal, plugin-not-
 *     installed, timeout) is recorded, never retried silently;
 *   - on a -1708 (script-trust modal) result, further probes stop — the
 *     modal is evidence, and piling DoScriptFile calls on it helps nobody;
 *   - cleanup quits via Apple Event `quit`, escalates to SIGTERM/SIGKILL
 *     only for the pid this run provably started (pid + start time are
 *     recorded before launch).
 *
 * Requires `npm run build` first (the probe drives `dist/`).
 *
 * Usage:
 *   node scripts/poc/session/bootstrap-495.mjs --install "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app" \
 *       --work <dir> [--uid 501] [--label ae2027-run1] [--out <file>]
 *
 * `<dir>` must be absolute and private (mode 700); it receives
 * staging/probe.jsx, per-label result dirs with marker/result JSON, and
 * timeline.jsonl. Outcome is one JSON document on stdout (and --out).
 */
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const distHostProcesses = resolve(here, "..", "..", "..", "dist", "driver", "hosts", "host-processes.js");
const distInvocation = resolve(here, "..", "..", "..", "dist", "driver", "script-invocation.js");
const distCensus = resolve(here, "..", "..", "..", "dist", "platform", "darwin", "observe", "window-census.js");

const { psProcesses } = await import(distHostProcesses);
const { probeMacScriptingPlugin, MAC_DO_SCRIPT_FILE } = await import(distInvocation);
const { windowServerCensus, censusForPid } = await import(distCensus);

const POLL_MS = 250;
const VM_CONFIRM = 2; // consecutive "loaded" answers, matching awaitScriptable
const PROBE_TIMEOUT_MS = 30_000;
const QUIT_TIMEOUT_MS = 45_000;
const MAX_OBSERVE_MS = 240_000;

function fail(message) {
  console.error(`poc-bootstrap-495: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { install: undefined, work: undefined, label: "run", out: undefined, uid: userInfo().uid };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--work") options.work = argv[++i];
    else if (arg === "--label") options.label = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--uid") options.uid = Number(argv[++i]);
    else fail(`unknown argument ${arg}`);
  }
  if (options.install === undefined || options.work === undefined) {
    fail("usage: --install <app path> --work <dir> [--uid N] [--label name] [--out file]");
  }
  if (!Number.isInteger(options.uid) || options.uid <= 0) fail("--uid must be a positive integer");
  return options;
}

function shFile(command, args, timeoutMs = 10_000) {
  return new Promise((resolvePromise) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolvePromise({
        code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
        stdout: String(stdout),
        stderr: String(stderr),
        error,
      });
    });
  });
}

/** Run `command args` inside the console user's session. */
function inSession(uid, command, args, timeoutMs = 10_000) {
  return shFile("launchctl", ["asuser", String(uid), command, ...args], timeoutMs);
}

/** Synchronous in-session exec for the census runner seam. */
function inSessionSync(uid, command, args, timeoutMs = 30_000) {
  return execFileSync("launchctl", ["asuser", String(uid), command, ...args], {
    timeout: timeoutMs,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
}

/** pids whose executable is exactly <app>/Contents/MacOS/After Effects. */
function aePids(appPath, processes) {
  const exe = join(appPath, "Contents", "MacOS", "After Effects");
  return processes.filter((p) => p.executable === exe);
}

/** Fire one DoScriptFile via the driver's exact AppleScript form. */
async function doScriptFile(uid, appPath, jsxPath, scriptPath) {
  writeFileSync(scriptPath, `${MAC_DO_SCRIPT_FILE.join("\n")}\n`);
  const started = Date.now();
  const res = await inSession(uid, "osascript", [scriptPath, appPath, jsxPath], PROBE_TIMEOUT_MS);
  return { ...res, elapsedMs: Date.now() - started };
}

function writeProbeJsx(jsxPath, markerPath) {
  // Read by AE's ExtendScript engine: ES3, side-effect-light. Writes a marker
  // (file I/O is enabled on this host's prefs) and swallows errors so a
  // refused write cannot mask the handler-registration signal.
  const body = [
    "(function () {",
    "  try {",
    `    var f = new File(${JSON.stringify(markerPath)});`,
    '    f.open("w");',
    '    f.write("version=" + app.version + " build=" + app.buildNumber + "\\n");',
    "    f.close();",
    "  } catch (e) {}",
    "})();",
    "",
  ].join("\n");
  writeFileSync(jsxPath, body);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const appPath = resolve(options.install);
  const exe = join(appPath, "Contents", "MacOS", "After Effects");
  if (!existsSync(exe)) fail(`not an After Effects app bundle: ${appPath}`);
  const uid = options.uid;

  const work = resolve(options.work);
  if (!work.startsWith("/") || !existsSync(work)) fail("--work must be an existing absolute dir");
  const st = statSync(work);
  if ((st.mode & 0o077) !== 0) fail("--work must be mode 700 (chmod 700 first)");
  chmodSync(work, 0o700);

  const processes = psProcesses();
  const preExisting = aePids(appPath, processes);
  if (preExisting.length > 0) {
    fail(
      `target install already has ${preExisting.length} running After Effects process(es) ` +
        `(${preExisting.map((p) => p.pid).join(", ")}); this probe never attaches to an instance it did not start`,
    );
  }

  const staging = join(work, "staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const jsxPath = join(staging, "poc-495-probe.jsx");
  const resultDir = join(work, options.label.replace(/[^A-Za-z0-9._-]/g, "_"));
  mkdirSync(resultDir, { recursive: true, mode: 0o700 });
  const markerPath = join(resultDir, "marker.txt");
  const doScriptPath = join(resultDir, "do-script-file.applescript");
  writeProbeJsx(jsxPath, markerPath);

  const timeline = [];
  const mark = (event, data = {}) => {
    const row = { t: Date.now(), event, ...data };
    timeline.push(row);
    console.error(`[${new Date(row.t).toISOString()}] ${event} ${JSON.stringify(data)}`);
  };

  mark("preflight", { appPath, uid, jsxPath, sessionEntry: "launchctl asuser" });

  // --- launch ---------------------------------------------------------
  const tLaunch = Date.now();
  const openRes = await inSession(uid, "open", [appPath], 15_000);
  mark("open-issued", { code: openRes.code, stderr: openRes.stderr.trim().slice(0, 300) });

  // --- observe ---------------------------------------------------------
  let pid = null;
  let pidStartedAt = null;
  let firstWindowAt = null;
  let firstLoadedAt = null;
  let consecutiveLoaded = 0;
  let lastVmState = "unknown";
  let censusCache = { available: false, windows: [] };
  let censusAt = 0;
  const probes = [];
  let stopProbing = false;
  const deadline = tLaunch + MAX_OBSERVE_MS;

  const censusNow = async () => {
    if (Date.now() - censusAt < 900) return censusCache;
    censusAt = Date.now();
    try {
      const c = windowServerCensus((program, args) => inSessionSync(uid, program, args));
      censusCache = c.available === true ? c : { available: false, windows: [] };
    } catch {
      censusCache = { available: false, windows: [] };
    }
    return censusCache;
  };

  const fireProbe = async (name, offsetBasis) => {
    const before = existsSync(markerPath) ? readFileSync(markerPath, "utf-8") : null;
    const res = await doScriptFile(uid, appPath, jsxPath, doScriptPath);
    const after = existsSync(markerPath) ? readFileSync(markerPath, "utf-8") : null;
    const row = {
      name,
      offsetMs: Date.now() - (offsetBasis ?? tLaunch),
      code: res.code,
      elapsedMs: res.elapsedMs,
      stderr: res.stderr.trim().slice(0, 500),
      stdout: res.stdout.trim().slice(0, 300),
      markerBefore: before,
      markerAfter: after,
      markerWritten: after !== null && after !== before,
    };
    probes.push(row);
    mark(`probe-${name}`, {
      code: row.code,
      elapsedMs: row.elapsedMs,
      stderr: row.stderr.slice(0, 160),
      markerWritten: row.markerWritten,
    });
    // -1708 = script-trust approval modal is up. More DoScriptFile calls
    // cannot succeed until a human answers it; stop and record.
    if (row.stderr.includes("1708")) {
      stopProbing = true;
      mark("probe-stop", { reason: "script-trust refusal (-1708); modal presumed up" });
    }
  };

  let earlyProbeFired = false;
  let atMapProbeFired = false;
  let settledProbeFired = false;
  let settledAt = null;

  while (Date.now() < deadline) {
    const now = Date.now();
    const proc = psProcesses().find((p) => p.executable === exe);
    if (proc !== undefined && pid === null) {
      pid = proc.pid;
      pidStartedAt = proc.startedAt;
      mark("pid-appeared", { pid, startedAt: pidStartedAt });
    }
    if (pid === null) {
      await sleep(POLL_MS);
      continue;
    }

    const census = await censusNow();
    const owned = censusForPid(census, pid);
    if (owned.windowCount > 0 && firstWindowAt === null) {
      firstWindowAt = now;
      mark("first-window", { windows: owned.windowCount, onScreen: owned.onScreenCount });
    }

    const vm = await probeMacScriptingPlugin(pid);
    lastVmState = vm;
    if (vm === "loaded") {
      consecutiveLoaded += 1;
      if (firstLoadedAt === null) {
        firstLoadedAt = now;
        mark("first-vmmap-loaded", { pid });
      }
    } else {
      consecutiveLoaded = 0;
    }

    // Early probe: one shot ~0.5 s after `open` returns — before any window
    // or vmmap-loaded signal can exist. This is the controlled "during
    // boot" injection the issue asks about; its failure mode is the
    // evidence. (Run ae2027-run1 used a later 3 s/window trigger; the
    // earlier firing is the boundary probe.)
    if (!earlyProbeFired && !stopProbing) {
      const procAge = now - tLaunch;
      if (procAge >= 500 && consecutiveLoaded === 0) {
        earlyProbeFired = true;
        mark("early-probe-decision", { procAgeMs: procAge, firstWindowAt, vmState: lastVmState });
        await fireProbe("early", firstWindowAt ?? tLaunch);
      }
    }

    // At-map probe: the moment the product gate would open (2 consecutive
    // loaded) — measures whether map-loaded is already sufficient.
    if (!atMapProbeFired && consecutiveLoaded >= VM_CONFIRM && !stopProbing) {
      atMapProbeFired = true;
      mark("atmap-probe-decision", {
        firstLoadedAt,
        confirmAt: now,
        mapToProbeMs: now - (firstLoadedAt ?? now),
      });
      await fireProbe("at-map", firstLoadedAt);
      settledAt = now;
    }

    // Settled probe: ~5 s after the at-map probe, sanity re-check.
    if (atMapProbeFired && !settledProbeFired && settledAt !== null && now - settledAt >= 5000 && !stopProbing) {
      settledProbeFired = true;
      await fireProbe("settled", settledAt);
    }

    if (stopProbing || settledProbeFired) break;
    await sleep(POLL_MS);
  }

  mark("observe-done", {
    pid,
    firstWindowAtMs: firstWindowAt === null ? null : firstWindowAt - tLaunch,
    firstLoadedAtMs: firstLoadedAt === null ? null : firstLoadedAt - tLaunch,
    lastVmState,
    probes: probes.length,
  });

  // --- cleanup ---------------------------------------------------------
  if (pid !== null) {
    const quit = await inSession(uid, "osascript", ["-e", `tell application ${JSON.stringify(appPath)} to quit`], QUIT_TIMEOUT_MS);
    mark("quit-issued", { code: quit.code, stderr: quit.stderr.trim().slice(0, 200) });
    const quitDeadline = Date.now() + 30_000;
    while (Date.now() < quitDeadline) {
      const alive = psProcesses().some((p) => p.pid === pid && p.executable === exe);
      if (!alive) break;
      await sleep(500);
    }
    let alive = psProcesses().some((p) => p.pid === pid && p.executable === exe);
    if (alive) {
      mark("quit-escalate", { signal: "SIGTERM" });
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone — the liveness re-check below is the authority
      }
      await sleep(8000);
      alive = psProcesses().some((p) => p.pid === pid && p.executable === exe);
      if (alive) {
        mark("quit-escalate", { signal: "SIGKILL" });
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone — the liveness re-check below is the authority
        }
        await sleep(2000);
      }
    }
    mark("cleanup-done", { pid, stillAlive: psProcesses().some((p) => p.pid === pid && p.executable === exe) });
  }

  const result = {
    label: options.label,
    appPath,
    jsxPath,
    pid,
    pidStartedAt,
    tLaunch,
    firstWindowAtMs: firstWindowAt === null ? null : firstWindowAt - tLaunch,
    firstLoadedAtMs: firstLoadedAt === null ? null : firstLoadedAt - tLaunch,
    probes,
    timeline,
  };
  const outPath = join(resultDir, "result.json");
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(work, "timeline.jsonl"), `${timeline.map((r) => JSON.stringify(r)).join("\n")}\n`);
  if (options.out !== undefined) {
    writeFileSync(resolve(options.out), `${JSON.stringify(result, null, 2)}\n`);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        resultPath: outPath,
        firstWindowAtMs: result.firstWindowAtMs,
        firstLoadedAtMs: result.firstLoadedAtMs,
        probes: probes.map((p) => ({
          name: p.name,
          code: p.code,
          elapsedMs: p.elapsedMs,
          markerWritten: p.markerWritten,
          stderr: p.stderr.slice(0, 120),
        })),
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(`poc-bootstrap-495: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
