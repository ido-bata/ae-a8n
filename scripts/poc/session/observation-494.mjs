#!/usr/bin/env node
/**
 * Issue #494 (PoC-A) real-host experiment: observation-axis comparison
 * under AX flapping / capture conditions.
 *
 * For every GUI process visible to the WindowServer census, this probe
 * measures each observation axis independently and records whether the
 * axes agree:
 *
 *   census   CGWindowList window census (dist/platform/darwin/observe/window-census)
 *   ax-raw   AXUIElementCopyAttributeValue(AXWindows) via a compiled
 *            swift helper — no System Events, no Automation grant
 *   ax-osa   `osascript` System Events `tell process` — the mechanism the
 *            production listWindows path uses; expected to hit TCC
 *            (-1743) on hosts without the grant, which is itself data
 *   capture  `screencapture -x` full-screen + tesseract OCR — the pixel
 *            axis; records latency and whether text came back at all
 *   ps       process presence (baseline; never flaps)
 *
 * Controls (issue requirement): Finder window, a TextEdit marker window
 * with a unique string, and whatever GUI apps are already running.
 * AE normal-window / modal controls reuse the documented baselines
 * (#304/#321/#322, docs/evidence/boot-attribution-2026-11-26) — this
 * probe does not launch After Effects.
 *
 * Usage:
 *   node scripts/poc/session/observation-494.mjs snapshot [--passes N]
 *       [--interval-ms MS] [--uid UID] [--out FILE] [--work DIR]
 *       [--controls] [--no-ocr]
 *
 * Requires `npm run build` (imports dist/) and swiftc + tesseract on
 * PATH for the ax-raw / capture axes (their absence is recorded, not
 * fatal). All session-bound commands go through `launchctl asuser`.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const distCensus = resolve(repoRoot, "dist", "platform", "darwin", "observe", "window-census.js");
const distHostProcesses = resolve(repoRoot, "dist", "driver", "hosts", "host-processes.js");
const axWindowsSrc = resolve(repoRoot, "scripts", "isolated-session", "swift", "ax", "ax-windows.swift");

const { windowServerCensus, censusForPid } = await import(distCensus);
const { psProcesses } = await import(distHostProcesses);

const AX_TIMEOUT_MS = 15_000;
const OSA_TIMEOUT_MS = 15_000;
const CAPTURE_TIMEOUT_MS = 30_000;
const OCR_TIMEOUT_MS = 60_000;

function fail(message) {
  console.error(`poc-observation-494: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = {
    passes: 1,
    intervalMs: 20_000,
    uid: userInfo().uid,
    out: undefined,
    work: "/tmp/poc494",
    controls: false,
    ocr: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--passes") o.passes = Number(argv[++i]);
    else if (a === "--interval-ms") o.intervalMs = Number(argv[++i]);
    else if (a === "--uid") o.uid = Number(argv[++i]);
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--work") o.work = argv[++i];
    else if (a === "--controls") o.controls = true;
    else if (a === "--no-ocr") o.ocr = false;
    else fail(`unknown argument ${a}`);
  }
  return o;
}

let OPTIONS;

function shFile(command, args, timeoutMs = 10_000) {
  return new Promise((res) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      res({
        code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
        stdout: String(stdout),
        stderr: String(stderr),
      });
    });
  });
}
const inSession = (uid, cmd, args, t) => shFile("launchctl", ["asuser", String(uid), cmd, ...args], t);
const inSessionSync = (uid, cmd, args, t = 30_000) =>
  execFileSync("launchctl", ["asuser", String(uid), cmd, ...args], {
    timeout: t,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });

/** Compile the AX helper once into the work dir; cached across passes. */
function ensureAxHelper(work) {
  const binDir = join(work, "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const bin = join(binDir, "ax-windows");
  if (existsSync(bin)) return bin;
  try {
    execFileSync("swiftc", ["-O", axWindowsSrc, "-o", bin], { timeout: 120_000, stdio: "pipe" });
  } catch (error) {
    return { error: `swiftc failed: ${String(error?.message ?? error).slice(0, 200)}` };
  }
  return bin;
}

async function censusSnapshot() {
  const t0 = performance.now();
  try {
    const c = windowServerCensus((prog, args) => inSessionSync(OPTIONS.uid, prog, args));
    return { ok: true, ms: Math.round(performance.now() - t0), census: c };
  } catch (error) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: String(error?.message ?? error).slice(0, 200) };
  }
}

async function axRaw(pid, helper) {
  const t0 = performance.now();
  const res = await inSession(OPTIONS.uid, helper, [String(pid)], AX_TIMEOUT_MS);
  const ms = Math.round(performance.now() - t0);
  const out = res.stdout;
  const trusted = /trusted=(\w+)/.exec(out)?.[1] ?? "unknown";
  const winLine = /^windows=(\d+)/m.exec(out);
  const noneLine = /windows: none/.test(out);
  return {
    ok: res.code === 0,
    ms,
    trusted,
    windowCount: winLine ? Number(winLine[1]) : noneLine ? 0 : null,
    answered: winLine !== null || noneLine,
    stderr: res.stderr.slice(0, 200),
  };
}

async function axOsa(pid, procName) {
  const script = [
    'tell application "System Events"',
    `  tell process ${JSON.stringify(procName)}`,
    "    count windows",
    "  end tell",
    "end tell",
  ].join("\n");
  const t0 = performance.now();
  const res = await inSession(OPTIONS.uid, "osascript", ["-e", script], OSA_TIMEOUT_MS);
  const ms = Math.round(performance.now() - t0);
  const n = /^\d+$/.test(res.stdout.trim()) ? Number(res.stdout.trim()) : null;
  return {
    ok: res.code === 0 && n !== null,
    ms,
    windowCount: n,
    error: res.code === 0 ? null : (res.stderr.trim() || `exit ${res.code}`).slice(0, 200),
  };
}

let ocrLangs = null;
async function ensureOcrLangs() {
  if (ocrLangs !== null) return ocrLangs;
  const res = await shFile("tesseract", ["--list-langs"], 10_000);
  ocrLangs = res.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => /^[a-z]{3}$/.test(s));
  return ocrLangs;
}

async function captureAxis(work) {
  const t0 = performance.now();
  const png = join(work, `screen-${Date.now()}.png`);
  const cap = await inSession(OPTIONS.uid, "/usr/sbin/screencapture", ["-x", "-o", png], CAPTURE_TIMEOUT_MS);
  const captureMs = Math.round(performance.now() - t0);
  if (cap.code !== 0 || !existsSync(png)) {
    return { ok: false, captureMs, error: (cap.stderr.trim() || `exit ${cap.code}`).slice(0, 200) };
  }
  const base = { ok: true, captureMs, bytes: readFileSync(png).length };
  if (!OPTIONS.ocr) return { ...base, ocr: "skipped" };
  const langs = await ensureOcrLangs();
  const use = ["jpn", "eng"].filter((l) => langs.includes(l));
  if (use.length === 0) return { ...base, ocr: "no-langs" };
  const t1 = performance.now();
  // leptonica fails to open files through the /tmp symlink ("failed to open
  // locally with tail ..."); the resolved /private/tmp path works.
  const ocrPath = realpathSync(png);
  const ocr = await shFile("tesseract", [ocrPath, "stdout", "-l", use.join("+"), "--psm", "3"], OCR_TIMEOUT_MS);
  const ocrMs = Math.round(performance.now() - t1);
  const text = ocr.stdout.trim();
  return {
    ...base,
    ocr: ocr.code === 0 ? "ok" : `exit ${ocr.code}`,
    ocrMs,
    ocrChars: text.length,
    ocrHead: text.split("\n").slice(0, 3).join(" / ").slice(0, 200),
  };
}

async function openControls(work) {
  // Finder control: a folder window with a unique name.
  const markerDir = join(work, "finder-marker-poc494");
  mkdirSync(markerDir, { recursive: true });
  const finder = await inSession(OPTIONS.uid, "open", [markerDir], 15_000);
  // TextEdit control: a document containing a unique marker string.
  const docPath = join(work, "marker-poc494.txt");
  writeFileSync(docPath, "POC494-MARKER-7f3a9c unique observation control string\n");
  const textedit = await inSession(OPTIONS.uid, "open", ["-a", "TextEdit", docPath], 15_000);
  return {
    finderDir: markerDir,
    finderOpen: finder.code === 0,
    texteditDoc: docPath,
    texteditOpen: textedit.code === 0,
  };
}

async function snapshot(passIndex) {
  const started = new Date().toISOString();
  const censusRes = await censusSnapshot();
  const result = { pass: passIndex, started, census: null, capture: null, targets: [] };
  if (!censusRes.ok) {
    result.census = { ok: false, error: censusRes.error, ms: censusRes.ms };
    return result;
  }
  const c = censusRes.census;
  result.census = { ok: c.available, ms: censusRes.ms, reason: c.available ? null : c.reason, windowTotal: c.windows.length };
  if (!c.available) return result;

  // One capture per pass (full screen), independent of per-pid axes.
  result.capture = await captureAxis(OPTIONS.work);

  // GUI apps = census owners with >=1 window, deduped by pid, capped for budget.
  const byPid = new Map();
  for (const w of c.windows) {
    if (!byPid.has(w.pid)) byPid.set(w.pid, { pid: w.pid, owner: w.owner, windows: [] });
    byPid.get(w.pid).windows.push({ name: w.name, bounds: w.bounds, onScreen: w.onScreen });
  }
  const procs = psProcesses();
  const targets = [...byPid.values()].slice(0, 20);
  const helper = OPTIONS.work && existsSync(join(OPTIONS.work, "bin", "ax-windows"))
    ? join(OPTIONS.work, "bin", "ax-windows")
    : ensureAxHelper(OPTIONS.work);
  const axHelperError = typeof helper === "object" ? helper.error : null;

  for (const t of targets) {
    const owned = censusForPid(c, t.pid);
    const proc = procs.find((p) => p.pid === t.pid);
    // System Events knows processes by their executable/app name, not the
    // localized WindowServer owner ("自動入力" etc. fail with -1728).
    const procName = proc !== undefined ? proc.executable.split("/").pop() : t.owner;
    const entry = {
      pid: t.pid,
      owner: t.owner,
      procName,
      executable: proc?.executable ?? null,
      census: { windowCount: owned.windowCount, onScreenCount: owned.onScreenCount, named: t.windows.filter((w) => w.name).length },
      ps: proc !== undefined,
      axRaw: null,
      axOsa: null,
    };
    if (axHelperError === null) {
      entry.axRaw = await axRaw(t.pid, helper);
      entry.axOsa = await axOsa(t.pid, procName);
    } else {
      entry.axRaw = { ok: false, error: axHelperError };
      entry.axOsa = { ok: false, skipped: "ax helper unavailable" };
    }
    result.targets.push(entry);
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const phase = args[0];
  if (phase !== "snapshot") fail("phase required: snapshot");
  OPTIONS = parseArgs(args.slice(1));
  const work = resolve(OPTIONS.work);
  mkdirSync(work, { recursive: true, mode: 0o700 });

  let controls = null;
  if (OPTIONS.controls) {
    controls = await openControls(work);
    await sleep(4000); // let the windows appear before the first pass
  }

  const passes = [];
  for (let i = 0; i < OPTIONS.passes; i += 1) {
    passes.push(await snapshot(i));
    if (i + 1 < OPTIONS.passes) await sleep(OPTIONS.intervalMs);
  }

  const report = {
    issue: 494,
    phase: "poc-a-observation-axes",
    host: { platform: process.platform, arch: process.arch, uid: OPTIONS.uid, at: new Date().toISOString() },
    axes: ["census", "ax-raw", "ax-osa", "capture", "ps"],
    controls,
    ocrLanguages: OPTIONS.ocr ? await ensureOcrLangs() : "disabled",
    passes,
  };
  const json = JSON.stringify(report, null, 2);
  if (OPTIONS.out !== undefined) {
    const out = resolve(OPTIONS.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, json + "\n");
    console.log(`wrote ${out}`);
  } else {
    console.log(json);
  }
}

main().catch((error) => {
  console.error(`poc-observation-494: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
