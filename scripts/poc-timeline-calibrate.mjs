#!/usr/bin/env node
/**
 * Issue #509 timeline-geometry calibrator: derive the ruler frame
 * (`ScrubRequest.ruler.frame` for `src/timeline/controller.ts`) from
 * measured comp.time response, without relying on AE's AX tree (#406)
 * or the workspace XML layout format.
 *
 * Method (all gestures are session-tap `input-drag`, oracle is
 * `comp.time` readback):
 *   1. Launch owned AE + fixture comp, bind Timeline via Window menu.
 *   2. Locate the comp.time-active y: sweep a band at the bottom of the
 *      main window with short horizontal drags; a hit is |delta| > 0.
 *   3. Solve the x mapping at the hit y: one drag of known dx gives
 *      frames-per-px; one click at a known x plus the absolute
 *      post-click frame gives the time-origin x.
 *   4. Emit `ruler.frame` plus the calibration evidence.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc-timeline-calibrate.mjs \
 *     --install "/path/to/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-2026-12-02/timeline-calibrate-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "install-path.js");
const distWindowOps = resolve(root, "dist", "windowops", "darwin.js");
const distWindowOpsApi = resolve(root, "dist", "api", "window-ops.js");
const distMacSession = resolve(root, "dist", "driver", "mac-session.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { darwinWindowOpsOps, sessionWindowOpsExec } = await import(distWindowOps);
const { ensureDarwinWindowOpsHelpers } = await import(distWindowOpsApi);
const { runInSession } = await import(distMacSession);

const DRAG_HELPER = "/tmp/ae-a8n-poc-input-drag";
const DRAG_SWIFT = join(here, "isolated-session", "input-drag.swift");

// The comp.time-active strip measured ~10pt tall at ~75% of the window
// height on the 1710x1073 docked layout (y≈860 screen at window y=60;
// see timeline-channel-matrix-509-manual.json). Band spans 60–92% so
// alternate dock layouts (taller/shorter bottom panel group) still
// cover the strip; the yield-abort keeps a fully-covered sweep cheap.
const RULER_BAND = { yTopFrac: 0.60, yBottomFrac: 0.92, step: 4 };
const SWEEP_DRAG = { fromX: 780, toX: 980 };
const SLOPE_DRAG = { fromX: 800, toX: 1000 };
const CLICK_X = 1100;

// --- Workspace XML dock-tree locator (issue #603 finding) -------------
// AE persists each workspace's dock tree under
// ~/Library/Preferences/Adobe/After Effects/<ver>/ModifiedWorkspaces-J/
// UserWorkspace*.xml as prop.map XML. Splitter nodes carry
// Orient/Place fractions plus Sub1/Sub2 with *Vis flags (false =
// collapsed branch); leaves carry Frame/FrameProxy {CurrTab, TabIDs}.
// The デフォルト workspace keeps the Render Queue+Timeline group
// collapsed — the root cause of the mechanism-absent sweeps — while
// すべてのパネル docks Timeline as a visible strip. Rects are computed
// as window frame × split fractions; title/tab chrome makes the result
// approximate, so callers expand it and let the comp.time sweep stay
// the oracle.
const PROP_PAIR_TOKEN = /<prop\.pair>|<\/prop\.pair>/g;
const PROP_KEY = /<prop\.pair>\s*<key>([^<]*)<\/key>/g;

function parsePropPairs(text) {
  const out = [];
  PROP_KEY.lastIndex = 0;
  let m;
  while ((m = PROP_KEY.exec(text))) {
    const key = m[1];
    const valueStart = m.index + m[0].length;
    let depth = 0;
    let end = -1;
    PROP_PAIR_TOKEN.lastIndex = valueStart;
    let tok;
    while ((tok = PROP_PAIR_TOKEN.exec(text))) {
      if (tok[0] === "<prop.pair>") depth += 1;
      else if (depth === 0) { end = tok.index; break; }
      else depth -= 1;
    }
    if (end === -1) break;
    out.push([key, text.slice(valueStart, end)]);
    PROP_KEY.lastIndex = end + "</prop.pair>".length;
  }
  return out;
}

function unescapeXmlEntities(s) {
  return s.replace(/&(lt|gt|apos|quot|amp);/g, (whole, name) => ({
    lt: "<", gt: ">", apos: "'", quot: '"', amp: "&",
  })[name] ?? whole);
}

function parsePropValue(v) {
  v = v.trim();
  if (v.startsWith("<prop.list>")) {
    const inner = v.slice("<prop.list>".length);
    const cut = inner.lastIndexOf("</prop.list>");
    return parsePropMap(cut >= 0 ? inner.slice(0, cut) : inner);
  }
  const strMatch = v.match(/^<(string|ustring)>([\s\S]*)<\/\1>$/);
  if (strMatch) {
    const inner = strMatch[2];
    if (inner.startsWith("&lt;")) {
      const un = unescapeXmlEntities(inner);
      return un.includes("<prop.pair>") ? parsePropMap(un) : un;
    }
    return inner;
  }
  const numMatch = v.match(/^<(?:int|float)[^>]*>([-\d.eE+]+)<\//);
  if (numMatch) return Number(numMatch[1]);
  if (v.startsWith("<true/>")) return true;
  if (v.startsWith("<false/>")) return false;
  if (v.startsWith("<array>")) {
    return [...v.matchAll(/<string>([^<]*)<\/string>/g)].map((x) => x[1]);
  }
  return v.slice(0, 60);
}

function parsePropMap(text) {
  const obj = {};
  for (const [k, x] of parsePropPairs(text)) obj[k] = parsePropValue(x);
  return obj;
}

function findTimelineLeaf(node, rect) {
  if (node === null || typeof node !== "object") return null;
  const sp = node.Splitter;
  if (sp !== null && typeof sp === "object") {
    const orient = sp.Orient === true;
    const place = typeof sp.Place === "number" ? sp.Place : 0.5;
    const [x, y, w, h] = rect;
    const halves = orient
      ? [[x, y, w * place, h], [x + w * place, y, w * (1 - place), h]]
      : [[x, y, w, h * place], [x, y + h * place, w, h * (1 - place)]];
    for (const [idx, sub] of ["Sub1", "Sub2"].entries()) {
      if (!(sub in sp)) continue;
      if (sp[`${sub}Vis`] === false) continue;
      const hit = findTimelineLeaf(sp[sub], halves[idx]);
      if (hit) return hit;
    }
    return null;
  }
  const frame = node.Frame ?? node.FrameProxy;
  if (frame !== null && typeof frame === "object" &&
      Array.isArray(frame.TabIDs) && frame.TabIDs.includes("AE Timeline")) {
    return rect;
  }
  return null;
}

function workspaceTimelineRect(workspaceName, frame) {
  const prefsBase = join(homedir(), "Library", "Preferences", "Adobe", "After Effects");
  let versionDirs = [];
  try { versionDirs = readdirSync(prefsBase); } catch { return null; }
  for (const ver of versionDirs) {
    const dir = join(prefsBase, ver, "ModifiedWorkspaces-J");
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith(".xml")); } catch { continue; }
    for (const file of files) {
      let top;
      try { top = parsePropMap(readFileSync(join(dir, file), "utf8")); } catch { continue; }
      if (top.UserName !== workspaceName) continue;
      const tlf = top["TopLevelFrame-0"];
      if (tlf === null || typeof tlf !== "object") continue;
      const r = findTimelineLeaf(tlf, [frame.x, frame.y, frame.width, frame.height]);
      if (r !== null) {
        return { x: r[0], y: r[1], width: r[2], height: r[3], file };
      }
    }
  }
  return null;
}

function fail(message) {
  console.error(`poc-timeline-calibrate: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    project: undefined,
    out: undefined,
    sessionRoot: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--project") options.project = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--session-root") options.sessionRoot = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

function emit(evidence, outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`evidence written: ${outPath}`);
}

function pickMainWindow(windows) {
  let best = null;
  let bestArea = -1;
  for (const w of windows) {
    if (w.frame == null) continue;
    const area = w.frame.width * w.frame.height;
    if (area > bestArea) {
      bestArea = area;
      best = w;
    }
  }
  return best;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- BMP capture + diff ---------------------------------------------
// Panel localization without AX (#406): toggle the Timeline panel via
// its Window-menu item, capture before/after, and diff pixels. The
// changed region IS the panel's rendered rect — ruler included.

function captureBmp(path) {
  execFileSync("/usr/sbin/screencapture", ["-x", "-t", "bmp", path], { timeout: 15_000 });
}

/** Decode an uncompressed BMP (BI_RGB) to {width,height,data(BGRA)}. */
function decodeBmp(buf) {
  if (buf.toString("ascii", 0, 2) !== "BM") throw new Error("not a BMP");
  const pixelOffset = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  const width = buf.readInt32LE(18);
  const rawHeight = buf.readInt32LE(22);
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  // screencapture emits 32bpp BI_BITFIELDS (3) with a V4 header; for a
  // same-format pixel diff the exact channel masks don't matter.
  if (bpp !== 32 || (compression !== 0 && compression !== 3)) {
    throw new Error(`unsupported BMP: bpp=${bpp} compression=${compression}`);
  }
  void dibSize;
  const stride = Math.ceil((width * 4) / 4) * 4;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcY = topDown ? y : height - 1 - y;
    buf.copy(data, y * width * 4, pixelOffset + srcY * stride, pixelOffset + srcY * stride + width * 4);
  }
  return { width, height, data };
}

/** Bounding box of pixels differing beyond `threshold` per channel sum. */
function bmpDiffBounds(aPath, bPath, threshold = 60) {
  const a = decodeBmp(readFileSync(aPath));
  const b = decodeBmp(readFileSync(bPath));
  if (a.width !== b.width || a.height !== b.height) {
    return { error: `size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}` };
  }
  let minX = a.width, minY = a.height, maxX = -1, maxY = -1, changed = 0;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const i = (y * a.width + x) * 4;
      const d = Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) +
        Math.abs(a.data[i + 2] - b.data[i + 2]);
      if (d > threshold) {
        changed += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { changed: 0, captureWidth: a.width, captureHeight: a.height };
  return {
    changed, x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1,
    captureWidth: a.width, captureHeight: a.height,
  };
}

function ensureDragHelper() {
  if (existsSync(DRAG_HELPER)) return DRAG_HELPER;
  execFileSync("swiftc", ["-O", DRAG_SWIFT, "-o", DRAG_HELPER], { timeout: 180_000 });
  return DRAG_HELPER;
}

function tapSegment(session, action, x, y) {
  const result = runInSession(session, DRAG_HELPER, [
    action, "--x", String(Math.round(x)), "--y", String(Math.round(y)), "--tap", "session",
  ], { timeoutMs: 15_000 });
  if (result.status !== 0) {
    throw new Error(`input-drag ${action} exit ${result.status}: ${(result.stderr || result.stdout).slice(0, 200)}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { raw: result.stdout.slice(0, 200) };
  }
}

function sessionDrag(session, from, to, steps = 8) {
  tapSegment(session, "press", from.x, from.y);
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    tapSegment(session, "move", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
  }
  tapSegment(session, "release", to.x, to.y);
}

function sessionClick(session, x, y) {
  tapSegment(session, "press", x, y);
  tapSegment(session, "release", x, y);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const install = resolveInstall(process.platform, { installDir: options.install });
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-timeline-calibrate/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 300)}`);
  };

  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason = `in-scope AE already running: ${preexisting.join(",")}`;
    emit(evidence, outPath);
    return;
  }
  ensureDragHelper();
  step("drag-helper", { path: DRAG_HELPER });

  const transport = new api.ScriptInvocationTransport({ install });
  const launchOptions = {
    transport,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  };
  if (options.sessionRoot !== undefined) launchOptions.sessionRoot = options.sessionRoot;

  let ae = null;
  let target = null;
  try {
    ae = await AfterEffects.launch(launchOptions);
    target = ae.recoveryTarget();
    if (target === null) {
      evidence.outcome = "failed";
      evidence.reason = "recoveryTarget() is null";
      emit(evidence, outPath);
      return;
    }
    step("launch", { pid: target.pid, sessionKind: target.session.kind });
    await sleep(5000);

    if (options.project !== undefined) {
      await ae.openProject(resolve(options.project), { unsavedChanges: "discard" });
      step("open-project", { path: options.project });
    }
    const project = await ae.project();
    const compName = `poc-cal-${Date.now().toString(36)}`;
    const comp = await project.createComp({
      name: compName, width: 320, height: 240, duration: 10, frameRate: 30,
    });
    const compInfo = await comp.info();
    step("create-comp", { name: compName, duration: compInfo.duration, frameRate: compInfo.frameRate });
    try {
      await comp.addTextLayer({ name: "cal-AAA", text: "AAA" });
      await comp.openInViewer();
    } catch (error) {
      step("setup-warning", { error: String(error?.message ?? error).slice(0, 160) });
    }

    // Reset to the すべてのパネル workspace first: a fresh launch
    // restores whatever workspace the install last used, and the
    // デフォルト workspace XML shows the Render Queue+Timeline dock
    // group collapsed (Sub2Vis=false, CurrTab unset) — the panel is
    // bound yet unreachable, which produced 20+ mechanism-absent
    // sweeps. すべてのパネル docks Timeline as a visible full-width
    // strip. The menu re-read records what was offered.
    try {
      const ws = execFileSync("/usr/bin/osascript", ["-e", `
        tell application "System Events"
          tell (first process whose unix id is ${target.pid})
            set frontmost to true
            delay 0.4
            set wsItem to missing value
            set items_ to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            repeat with n in items_
              if n starts with "ワークスペース" then
                set wsItem to menu item n of menu 1 of menu bar item "ウィンドウ" of menu bar 1
                exit repeat
              end if
            end repeat
            if wsItem is missing value then return "no-workspace-menu"
            set subNames to name of every menu item of menu 1 of wsItem
            repeat with n in subNames
              if n is "すべてのパネル" then
                click menu item n of menu 1 of wsItem
                exit repeat
              end if
            end repeat
            delay 1.2
            return subNames as text
          end tell
        end tell
      `], { timeout: 30_000 });
      step("workspace-reset", { items: String(ws).slice(0, 300) });
    } catch (error) {
      step("workspace-reset-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    await sleep(800);

    // Bind Timeline to this comp — measured requirement on AE 2027:
    // the panel can be open yet bound to "(なし)". The osascript
    // returns the matched menu-item name (or "none") so a silent
    // no-match is visible in evidence instead of a bare {}.
    try {
      const tlName = execFileSync("/usr/bin/osascript", ["-e", `
        tell application "System Events"
          tell (first process whose unix id is ${target.pid})
            set frontmost to true
            delay 0.4
            set items_ to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            set tl to "none"
            repeat with n in items_
              if n starts with "タイムライン" then
                set mi to menu item n of menu 1 of menu bar item "ウィンドウ" of menu bar 1
                try
                  set mk to value of attribute "AXMenuItemMarkChar" of mi
                on error
                  set mk to ""
                end try
                if mk is "" or mk is missing value then
                  click mi
                  set tl to n & "|clicked-open"
                else
                  set tl to n & "|already-open:" & mk
                end if
                exit repeat
              end if
            end repeat
            delay 0.6
            set items3 to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            repeat with n in items3
              if n starts with "タイムライン" then return tl & "=>" & n
            end repeat
            return tl & "=>gone"
          end tell
        end tell
      `], { timeout: 30_000 });
      step("timeline-bind", { item: String(tlName).trim().slice(0, 120) });
    } catch (error) {
      step("timeline-bind-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    // Dump the full Window menu once — panel names reveal which dock
    // groups the restored workspace actually has (e.g. whether a
    // タイムライン entry exists at all).
    try {
      const menuDump = execFileSync("/usr/bin/osascript", ["-e", `
        tell application "System Events"
          tell (first process whose unix id is ${target.pid})
            set frontmost to true
            delay 0.3
            return name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1 as text
          end tell
        end tell
      `], { timeout: 30_000 });
      step("window-menu-dump", { items: String(menuDump).slice(0, 800) });
    } catch (error) {
      step("window-menu-dump-error", { error: String(error?.message ?? error).slice(0, 160) });
    }
    try {
      step("project-state", await project.state());
    } catch (error) {
      step("project-state-error", { error: String(error?.message ?? error).slice(0, 160) });
    }
    // Raise the Timeline panel through AE's own command dispatch —
    // the Window-menu click binds the panel but the docked group can
    // keep a sibling tab in front, leaving the ruler unrendered.
    for (const cmdName of ["タイムライン", "Timeline"]) {
      try {
        const cmd = await ae.menuCommand(cmdName);
        const res = await cmd.execute();
        step("timeline-raise", { name: cmdName, durationMs: res.durationMs });
        break;
      } catch (error) {
        step("timeline-raise-miss", {
          name: cmdName,
          error: String(error?.message ?? error).slice(0, 160),
        });
      }
    }
    await sleep(1500);

    const woHelpersDir = ensureDarwinWindowOpsHelpers();
    const censusFn = () => windowServerCensus(execFileCensusRunner());
    const surfaceOps = woHelpersDir === null ? null : darwinWindowOpsOps({
      pid: target.pid,
      exec: sessionWindowOpsExec({
        session: target.session,
        helpersDir: woHelpersDir,
        timeoutMs: 30_000,
      }),
    });
    if (surfaceOps === null) {
      evidence.outcome = "failed";
      evidence.reason = "window-ops helpers unavailable";
      emit(evidence, outPath);
      return;
    }

    let main = null;
    const listDeadline = Date.now() + 120_000;
    while (Date.now() < listDeadline) {
      try {
        const listing = surfaceOps.observeWindows();
        const census = censusFn();
        const rows = census.available ? census.windows : [];
        const infos = [...listing.windows];
        const fw = listing.focusedWindow;
        if (
          fw !== null &&
          !infos.some((w) =>
            w.title === fw.title && w.subrole === fw.subrole &&
            w.frame !== null && fw.frame !== null &&
            w.frame.x === fw.frame.x && w.frame.y === fw.frame.y &&
            w.frame.width === fw.frame.width && w.frame.height === fw.frame.height)
        ) {
          infos.push({ ...fw, index: 0 });
        }
        const mapped = infos.map((info) => {
          let attribution = "unmatched";
          if (info.frame !== null && rows.length > 0) {
            const f = info.frame;
            const mine = rows.filter((ws) =>
              ws.pid === target.pid && ws.bounds !== null &&
              Math.abs(ws.bounds.x - f.x) <= 4 && Math.abs(ws.bounds.y - f.y) <= 4 &&
              Math.abs(ws.bounds.width - f.width) <= 4 && Math.abs(ws.bounds.height - f.height) <= 4);
            if (mine.length === 1) attribution = "owned";
          }
          return { ...info, attribution };
        });
        const owned = mapped.filter((r) => r.attribution === "owned");
        main = pickMainWindow(owned.length > 0 ? owned : mapped);
        if (main !== null && main.frame != null) break;
      } catch (error) {
        step("observe-poll-error", { error: String(error?.message ?? error).slice(0, 200) });
      }
      await sleep(3000);
    }
    if (main === null || main.frame == null) {
      evidence.outcome = "failed";
      evidence.reason = "no framed owned window";
      emit(evidence, outPath);
      return;
    }
    step("main-window", { title: main.title, frame: main.frame, attribution: main.attribution });

    try {
      const wops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
      const moved = await wops.move({ x: 80, y: 60 });
      const afterFrame = moved?.after?.window?.frame ?? null;
      step("window-park", { verdict: moved?.verdict ?? null, frame: afterFrame });
      if (afterFrame !== null) main = { ...main, frame: afterFrame };
    } catch (error) {
      step("window-park-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    const frame = main.frame;
    evidence.windowFrame = frame;

    // The census sees every Space; a target window parked on a
    // non-visible Space can never receive the tap. Bail before burning
    // a sweep — and before any event could land on the visible Space's
    // foreign windows.
    const targetVisible = (() => {
      const c = censusFn();
      if (!c.available) return null;
      return c.windows.some(
        (w) => w.pid === target.pid && w.onScreen === true && w.bounds !== null &&
          w.bounds.width >= frame.width * 0.9,
      );
    })();
    step("target-visibility", { onScreen: targetVisible });
    if (targetVisible === false) {
      evidence.outcome = "interfered-foreign-window";
      evidence.reason = "target window is not on the visible Space";
      emit(evidence, outPath);
      return;
    }

    const tNow = async () => {
      const t = await comp.time();
      return { seconds: t.time, frame: t.frame };
    };

    const activateApp = () => {
      try {
        execFileSync("/usr/bin/osascript", [
          "-e",
          `tell application "System Events" to set frontmost of ` +
            `(first application process whose unix id is ${target.pid}) to true`,
        ], { timeout: 15_000 });
        return true;
      } catch {
        return false;
      }
    };
    const freshTopmostAt = (x, y) => {
      const c = censusFn();
      const rs = c.available ? c.windows : [];
      for (const w of rs) {
        // Census lists windows on every Space (optionAll). Only
        // on-screen rows can be hit-test targets for a session tap —
        // an off-Space AE window would otherwise mask the foreign
        // window actually under the point and defeat the yield check.
        if (w.onScreen === false || (w.layer ?? 0) < 0) continue;
        const b = w.bounds;
        if (b === null) continue;
        if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) {
          return { pid: w.pid, name: w.name ?? null };
        }
      }
      return null;
    };
    const ensureFrontmost = () => {
      activateApp();
      try {
        const listing = surfaceOps.observeWindows();
        return { frontmostPid: listing.frontmostPid ?? null, attested: listing.frontmostPid === target.pid };
      } catch (error) {
        return { frontmostPid: null, attested: false, error: String(error?.message ?? error).slice(0, 160) };
      }
    };

    // Diagnostic capture: when the sweep finds no comp.time-active y we
    // need the real panel layout, not just probe deltas (AX cannot see
    // inside the AE window — #406). One full-screen PNG before sweeping.
    const shotPath = outPath.replace(/\.json$/, "-presweep.png");
    try {
      execFileSync("/usr/sbin/screencapture", ["-x", shotPath], { timeout: 15_000 });
      step("pre-sweep-capture", { path: shotPath });
    } catch (error) {
      step("pre-sweep-capture-error", { error: String(error?.message ?? error).slice(0, 160) });
    }

    // Panel localization by toggle-diff: close the Timeline panel via
    // its Window-menu item, capture, reopen, capture, diff. The changed
    // bbox is the panel's rendered rect in pixels — the ruler strip
    // lives inside it. This is the AX-free answer to "where is the
    // docked timeline" (#406).
    let panelRect = null;
    try {
      // BMPs are ~30MB intermediates — keep them out of the evidence
      // dir; the diff bbox is the artifact that matters.
      const bmpA = join(tmpdir(), `ae-cal-panelA-${process.pid}.bmp`);
      const bmpB = join(tmpdir(), `ae-cal-panelB-${process.pid}.bmp`);
      const toggleTl = `
        tell application "System Events"
          tell (first process whose unix id is ${target.pid})
            set frontmost to true
            delay 0.4
            set items_ to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            repeat with n in items_
              if n starts with "タイムライン" then
                click menu item n of menu 1 of menu bar item "ウィンドウ" of menu bar 1
                return n
              end if
            end repeat
            return "none"
          end tell
        end tell`;
      captureBmp(bmpA);
      const closedName = execFileSync("/usr/bin/osascript", ["-e", toggleTl], { timeout: 30_000 });
      await sleep(1200);
      captureBmp(bmpB);
      const reopenedName = execFileSync("/usr/bin/osascript", ["-e", toggleTl], { timeout: 30_000 });
      await sleep(1200);
      const diff = bmpDiffBounds(bmpA, bmpB);
      // BMP pixels are device pixels; census/frame coords are points.
      // Derive the scale from the capture width vs the logical desktop
      // width (Finder desktop bounds), not a hardcoded retina factor.
      let desktopW = null;
      try {
        const b = execFileSync("/usr/bin/osascript", ["-e",
          'tell application "Finder" to get (item 3 of (bounds of window of desktop)) - (item 1 of (bounds of window of desktop))'],
          { timeout: 15_000 });
        desktopW = Number(String(b).trim());
      } catch { /* scale stays unknown — record px only */ }
      const pxPerPt = desktopW !== null && diff.captureWidth !== undefined
        ? diff.captureWidth / desktopW : null;
      if (pxPerPt !== null && diff.changed !== undefined && diff.changed > 0) {
        panelRect = {
          x: diff.x / pxPerPt, y: diff.y / pxPerPt,
          width: diff.width / pxPerPt, height: diff.height / pxPerPt,
        };
      }
      step("panel-toggle-diff", {
        closedItem: String(closedName).trim().slice(0, 120),
        reopenedItem: String(reopenedName).trim().slice(0, 120),
        diffPx: diff,
        diffPt: pxPerPt !== null && diff.changed !== undefined && diff.changed > 0
          ? {
              x: diff.x / pxPerPt, y: diff.y / pxPerPt,
              width: diff.width / pxPerPt, height: diff.height / pxPerPt,
            }
          : null,
        pxPerPt,
      });
      for (const p of [bmpA, bmpB]) {
        try { rmSync(p, { force: true }); } catch { /* best effort */ }
      }
    } catch (error) {
      step("panel-toggle-diff-error", { error: String(error?.message ?? error).slice(0, 200) });
    }

    // Workspace-XML dock-tree locator: deterministic panel rect for the
    // workspace just applied via the menu (すべてのパネル). Preferred
    // over the toggle-diff estimate — it cannot be fooled by sibling
    // reflow — but expanded vertically because split fractions apply
    // to the client area while `frame` includes the title/tab chrome.
    const xmlRect = workspaceTimelineRect("すべてのパネル", frame);
    if (xmlRect !== null) {
      const { file, ...rect } = xmlRect;
      // Chrome pushes the client area DOWN relative to the frame, so
      // expand asymmetrically — probing far above the strip would land
      // on the neighbouring panel group (tab bars there can start a
      // tab drag).
      const expanded = { ...rect, y: rect.y - 24, height: rect.height + 88 };
      step("panel-rect-from-workspace-xml", { xmlRect: rect, file, expanded });
      panelRect = expanded;
    } else {
      step("panel-rect-from-workspace-xml", { xmlRect: null });
    }

    let yTop = frame.y + frame.height * RULER_BAND.yTopFrac;
    let yBottom = frame.y + frame.height * RULER_BAND.yBottomFrac;
    let sweepFromX = SWEEP_DRAG.fromX;
    let sweepToX = SWEEP_DRAG.toX;
    // If the toggle-diff localized the panel group, restrict the sweep
    // to it — unless the diff spans most of the window, which means
    // sibling reflow noise rather than the panel itself.
    // Sanity: the diff rect must actually overlap the AE window — a
    // capture of a different display would produce plausible-looking
    // garbage otherwise.
    const rectOverlapsWindow = panelRect !== null &&
      panelRect.x < frame.x + frame.width && panelRect.x + panelRect.width > frame.x &&
      panelRect.y < frame.y + frame.height && panelRect.y + panelRect.height > frame.y;
    if (panelRect !== null && !rectOverlapsWindow) {
      step("panel-rect-rejected", { panelRect, reason: "no overlap with window frame" });
      panelRect = null;
    }
    if (panelRect !== null && panelRect.height < frame.height * 0.6 && panelRect.width > 200) {
      yTop = Math.max(frame.y + 4, panelRect.y - 6);
      yBottom = Math.min(frame.y + frame.height - 4, panelRect.y + panelRect.height + 6);
      const cx = panelRect.x + panelRect.width / 2;
      sweepFromX = Math.min(Math.max(cx - 100, frame.x + 8), frame.x + frame.width - 208);
      sweepToX = sweepFromX + 200;
      step("sweep-region-from-diff", { panelRect, yTop, yBottom, sweepFromX, sweepToX });
    }
    // Sweep top-down within the band (smallest y first): foreign windows
    // commonly cover the bottom strip, and probing the likely-clear
    // upper rows first finds hits before reaching the covered region.
    // The consecutive-yield abort still bounds a fully-covered sweep.
    const band = [];
    for (let y = yTop; y <= yBottom; y += RULER_BAND.step) band.push(y);
    step("ruler-band-plan", { yTop: Math.round(yTop), yBottom: Math.round(yBottom), step: RULER_BAND.step, rows: band.length });

    // --- Phase 1: find the comp.time-active y -------------------------
    const hits = [];
    const probes = [];
    const CONSECUTIVE_YIELD_ABORT = 8;
    let consecutiveYields = 0;
    for (const y of band) {
      if (consecutiveYields >= CONSECUTIVE_YIELD_ABORT) {
        step("y-sweep-abort", {
          reason: "foreign-window-topmost on consecutive probes",
          consecutiveYields,
          probedRows: probes.length,
        });
        break;
      }
      const fm = ensureFrontmost();
      const before = await tNow();
      const midX = (sweepFromX + sweepToX) / 2;
      const top = freshTopmostAt(midX, y);
      const rec = { y: Math.round(y), frontmostAttested: fm.attested, topAtMid: top, timeBefore: before };
      if (top !== null && top.pid !== target.pid) {
        rec.yielded = "foreign-window-topmost";
        probes.push(rec);
        consecutiveYields += 1;
        step(`probe-y${Math.round(y)}-yield`, rec);
        continue;
      }
      consecutiveYields = 0;
      try {
        sessionDrag(target.session, { x: sweepFromX, y }, { x: sweepToX, y }, 8);
        await sleep(400);
        const after = await tNow();
        rec.timeAfter = after;
        rec.deltaFrames = after.frame - before.frame;
      } catch (error) {
        rec.error = String(error?.message ?? error).slice(0, 200);
      }
      probes.push(rec);
      if (rec.deltaFrames !== undefined && rec.deltaFrames !== 0) {
        hits.push(rec);
        step(`probe-y${Math.round(y)}-hit`, { y: rec.y, deltaFrames: rec.deltaFrames });
      }
    }
    evidence.ySweep = probes;
    step("y-sweep-summary", {
      rows: probes.length,
      hits: hits.map((h) => ({ y: h.y, deltaFrames: h.deltaFrames })),
      yielded: probes.filter((p) => p.yielded).length,
    });
    if (hits.length === 0) {
      evidence.outcome = probes.some((p) => p.yielded === "foreign-window-topmost")
        ? "interfered-foreign-window"
        : "mechanism-absent";
      evidence.reason = "no probed y moved comp.time";
      emit(evidence, outPath);
      return;
    }

    // The ruler strip is ~10pt tall; use the hit-band centre as ruler y.
    const hitYs = hits.map((h) => h.y);
    const rulerY = Math.round((Math.min(...hitYs) + Math.max(...hitYs)) / 2);
    step("ruler-y", { rulerY, hitYs });

    // Phase 2/3 x coordinates follow the localized panel rect when the
    // diff produced one — a right/left-docked timeline leaves the fixed
    // SLOPE_DRAG/CLICK_X constants outside the ruler.
    let axisFromX = SLOPE_DRAG.fromX;
    let axisToX = SLOPE_DRAG.toX;
    let clickX = CLICK_X;
    if (panelRect !== null && panelRect.width > 240) {
      axisFromX = Math.max(panelRect.x + 24, frame.x + 8);
      axisToX = Math.min(panelRect.x + panelRect.width - 24, frame.x + frame.width - 8);
      if (axisToX - axisFromX > 100) {
        clickX = Math.round((axisFromX + axisToX) / 2);
      } else {
        axisFromX = SLOPE_DRAG.fromX;
        axisToX = SLOPE_DRAG.toX;
      }
    }
    step("axis-x-range", { axisFromX, axisToX, clickX, panelRect });

    // --- Phase 2: frames-per-px slope at rulerY ------------------------
    const slopeProbe = async (x0, x1) => {
      ensureFrontmost();
      const midX = (x0 + x1) / 2;
      const top = freshTopmostAt(midX, rulerY);
      if (top !== null && top.pid !== target.pid) {
        return { yielded: "foreign-window-topmost", top };
      }
      const before = await tNow();
      sessionDrag(target.session, { x: x0, y: rulerY }, { x: x1, y: rulerY }, 10);
      await sleep(400);
      const after = await tNow();
      return { before, after, deltaFrames: after.frame - before.frame, deltaPx: x1 - x0 };
    };
    const slope1 = await slopeProbe(axisFromX, axisToX);
    step("slope-probe-1", slope1);
    const slope2 = await slopeProbe(axisToX, axisFromX);
    step("slope-probe-2", slope2);
    const slopes = [slope1, slope2]
      .filter((s) => s.deltaFrames !== undefined && s.deltaFrames !== 0)
      .map((s) => s.deltaFrames / s.deltaPx);
    if (slopes.length === 0) {
      evidence.outcome = "mechanism-absent";
      evidence.reason = "slope probes produced no comp.time delta at ruler y";
      emit(evidence, outPath);
      return;
    }
    const framesPerPx = slopes.reduce((a, b) => a + b, 0) / slopes.length;

    // --- Phase 3: click at known x → absolute frame → origin x --------
    const clickRec = { x: clickX, y: rulerY };
    ensureFrontmost();
    const topClick = freshTopmostAt(clickX, rulerY);
    if (topClick !== null && topClick.pid !== target.pid) {
      clickRec.yielded = "foreign-window-topmost";
      clickRec.top = topClick;
    } else {
      clickRec.before = await tNow();
      sessionClick(target.session, clickX, rulerY);
      await sleep(400);
      clickRec.after = await tNow();
      // A click that did not move the CTI cannot anchor the origin —
      // the post-click frame would just be the stale position.
      clickRec.moved = clickRec.after.frame !== clickRec.before.frame;
    }
    step("click-probe", clickRec);

    let rulerFrame = null;
    if (clickRec.after !== undefined && clickRec.moved === true && framesPerPx !== 0) {
      const fAtClick = clickRec.after.frame;
      const originX = clickX - fAtClick / framesPerPx;
      const durationFrames = compInfo.duration * compInfo.frameRate;
      const axisWidth = durationFrames / Math.abs(framesPerPx);
      rulerFrame = {
        x: Math.round(originX * 10) / 10,
        y: rulerY,
        width: Math.round(axisWidth * 10) / 10,
        height: 10,
      };
      evidence.calibration = {
        framesPerPx,
        slopes,
        frameAtClickX: fAtClick,
        clickX,
        originX: rulerFrame.x,
        durationFrames,
      };
    }
    evidence.rulerFrame = rulerFrame;
    evidence.outcome = rulerFrame !== null ? "calibrated" : "mechanism-absent";
    evidence.reason = rulerFrame !== null
      ? `ruler frame resolved at y=${rulerY} via comp.time-guided calibration`
      : "click probe did not resolve the time origin";
  } catch (error) {
    evidence.outcome = "failed";
    evidence.reason = String(error?.message ?? error).slice(0, 400);
  } finally {
    if (ae !== null) {
      try {
        await ae.close({ unsavedChanges: "discard" });
        step("closed", {});
      } catch (error) {
        step("close-error", { error: String(error?.message ?? error).slice(0, 300) });
      }
    }
  }
  evidence.postflight = { remainingInScopePids: inScopeAEPids(install) };
  emit(evidence, outPath);
  console.log(`outcome: ${evidence.outcome}`);
}

main().catch((error) => {
  console.error(`poc-timeline-calibrate: ${error?.stack ?? error}`);
  process.exit(1);
});
