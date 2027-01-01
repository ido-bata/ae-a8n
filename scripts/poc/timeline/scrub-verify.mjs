#!/usr/bin/env node
/**
 * Issue #603 production-path verification: `ae.timeline().scrub` —
 * the consumer-facing mutate-gui op behind `timelineMutationGate()` —
 * against an owned After Effects, exactly as a consumer calls it.
 *
 * The 2026-12-03 A-SAFETY disposition permitted `scrub` only; this
 * script is the "PoC → permit → e2e" closing step the safety-gates
 * audit lists as the remaining item. Phases 1–3 are the same
 * comp.time-guided calibration `scripts/poc/timeline/calibrate.mjs` proved
 * (they construct the caller-supplied `ScrubRequest.ruler` — view-state
 * a consumer must measure, never a product path). Phase 4 is the
 * asserted path: `ae.timeline(locator).scrub({comp, frame, ruler})`
 * through the production controller — mutation gate, GUI lease,
 * audit, owned attribution, per-op pane/ruler re-resolution, bounded
 * `comp.time` postcondition — with an independent `comp.time()` read
 * as the external check.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/timeline/scrub-verify.mjs \
 *     --install "/path/to/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/timeline-scrub-verify-603.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { workspaceTimelineRect } from "../workspace/dock.mjs";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");
const distDispatcherTransport = resolve(root, "dist", "driver", "dispatch", "dispatcher-transport.js");
const distWindowOps = resolve(root, "dist", "windowops", "darwin.js");
const distWindowOpsApi = resolve(root, "dist", "api", "scene", "window-ops.js");
const distMacSession = resolve(root, "dist", "driver", "runtime", "mac-session.js");
const distApiTimeline = resolve(root, "dist", "api", "scene", "timeline.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { aeVersionFromInstallDir, aeScriptsVersion } = await import(distDispatcherTransport);
const { darwinWindowOpsOps, sessionWindowOpsExec } = await import(distWindowOps);
const { ensureDarwinWindowOpsHelpers } = await import(distWindowOpsApi);
const { runInSession } = await import(distMacSession);

const DRAG_HELPER = "/tmp/ae-a8n-poc-input-drag";
const DRAG_SWIFT = join(here, "..", "..", "isolated-session", "swift", "hid", "input-drag.swift");

// The comp.time-active strip measured ~10pt tall at ~75% of the window
// height on the 1710x1073 docked layout (y≈860 screen at window y=60;
// see timeline-channel-matrix-509-manual.json). Band spans 60–92% so
// alternate dock layouts (taller/shorter bottom panel group) still
// cover the strip; the yield-abort keeps a fully-covered sweep cheap.
const RULER_BAND = { yTopFrac: 0.60, yBottomFrac: 0.92, step: 4 };
const SWEEP_DRAG = { fromX: 780, toX: 980 };
const SLOPE_DRAG = { fromX: 800, toX: 1000 };
const CLICK_X = 1100;

function fail(message) {
  console.error(`poc-timeline-scrub-verify: ${message}`);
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
    if ((w.frame === null || w.frame === undefined)) continue;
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
  const workspaceVersionDir = aeScriptsVersion(aeVersionFromInstallDir(process.platform, options.install));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-timeline-scrub-e2e/v1",
    issue: 603,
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
      return;
    }
    step("launch", { pid: target.pid, sessionKind: target.session.kind });
    await sleep(5000);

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
            set AppleScript's text item delimiters to "|"
            set subText to subNames as text
            set AppleScript's text item delimiters to ""
            set clicked to "not-found"
            repeat with i from 1 to count of subNames
              set n to item i of subNames
              if n starts with "すべてのパネル" then
                click menu item i of menu 1 of wsItem
                set clicked to n
                exit repeat
              end if
            end repeat
            delay 1.2
            -- Verify: the Window-menu workspace item names the active
            -- workspace (ワークスペース「標準」). A click that did not
            -- take must be visible in evidence, not a silent no-op.
            set items2 to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            set activeName to "unknown"
            repeat with n in items2
              if n starts with "ワークスペース" and n contains "「" then
                set activeName to n
                exit repeat
              end if
            end repeat
            return "clicked=" & clicked & " active=" & activeName & " offered=" & subText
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
                -- Always click: an already-marked entry can still be
                -- bound to "(なし)", and only the click performs the
                -- comp bind (measured on AE 2027, same as
                -- scripts/poc/timeline/hold.mjs).
                click mi
                if mk is "" or mk is missing value then
                  set tl to n & "|clicked-open"
                else
                  set tl to n & "|clicked-marked:" & mk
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
    // Open the comp in its viewer AFTER the workspace switch and panel
    // bind: switching workspaces can close the comp viewer opened at
    // create time (observed: project.state.activeItem went null after
    // the すべてのパネル switch), leaving the timeline bound but the
    // comp without an active viewer context.
    try {
      await comp.openInViewer();
      step("open-in-viewer", { name: compName });
    } catch (error) {
      step("open-in-viewer-error", { error: String(error?.message ?? error).slice(0, 160) });
    }
    await sleep(1500);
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
      return;
    }

    let main = null;
    const listDeadline = Date.now() + 120_000;
    while (Date.now() < listDeadline) {
      // Nudge frontmost each poll: AX window vending follows sustained
      // activation, and a cold launch can sit unvended for tens of
      // seconds (observed run5 — 120s of empty listings, no error).
      activateApp();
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
        if (main !== null && (main.frame !== null && main.frame !== undefined)) break;
      } catch (error) {
        step("observe-poll-error", { error: String(error?.message ?? error).slice(0, 200) });
      }
      await sleep(3000);
    }
    if (main === null || (main.frame === null || main.frame === undefined)) {
      evidence.outcome = "failed";
      evidence.reason = "no framed owned window";
      return;
    }
    step("main-window", { title: main.title, frame: main.frame, attribution: main.attribution });

    // AE vends its AX window list only after sustained frontmost
    // activation (#406-class non-vend — the same host fact ae-test's
    // panel spec polls identify() for). Without the settle the
    // window-ops listing reads "0 window(s) observed", the park is a
    // no-op, and a window parked on a non-visible Space fails the
    // onScreen bail below (observed run2). Activate and wait for the
    // listing to populate before touching window geometry.
    const axSettleDeadline = Date.now() + 120_000;
    let axWindowCount = 0;
    while (Date.now() < axSettleDeadline) {
      activateApp();
      await sleep(2000);
      try {
        axWindowCount = surfaceOps.observeWindows().windows.length;
      } catch {
        axWindowCount = 0;
      }
      if (axWindowCount > 0) break;
    }
    step("ax-window-settle", {
      axWindowCount,
      waitedMs: 120_000 - (axSettleDeadline - Date.now()),
    });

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
      return;
    }

    const tNow = async () => {
      const t = await comp.time();
      return { seconds: t.time, frame: t.frame };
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
    //
    // Workspace-XML dock-tree locator runs FIRST: when it resolves the
    // panel rect, the toggle-diff is skipped entirely — it is redundant
    // then, and an interrupted close/reopen cycle can persist a
    // collapsed (Sub*Vis=false) Timeline group into the workspace file,
    // which is exactly the state that produced the mechanism-absent
    // sweeps.
    const xmlRect = workspaceTimelineRect("すべてのパネル", frame, { versionDir: workspaceVersionDir });
    let panelRect = null;
    if (xmlRect === null) {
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
    } else {
      step("panel-toggle-diff-skipped", { reason: "workspace-xml rect resolved" });
    }

    // Preferred over the toggle-diff estimate — it cannot be fooled by
    // sibling reflow — but expanded vertically because split fractions
    // apply to the client area while `frame` includes the title/tab
    // chrome.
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
    const fallbackSweepFromX = frame.x + frame.width * 0.40;
    const fallbackSweepToX = frame.x + frame.width * 0.90;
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
    const bandOf = (top, bottom) => {
      const out = [];
      for (let y = top; y <= bottom; y += RULER_BAND.step) out.push(y);
      return out;
    };
    const primaryBand = bandOf(yTop, yBottom);
    // Fallback: a stale or mis-parsed workspace-XML rect can narrow the
    // sweep to a band that never contains the ruler (observed: XML rect
    // at y≈380–660 while the docked strip sits at y≈860). When the
    // localized band finds nothing, sweep the full window-fraction band
    // once before declaring mechanism-absent.
    const fullYTop = frame.y + frame.height * RULER_BAND.yTopFrac;
    const fullYBottom = frame.y + frame.height * RULER_BAND.yBottomFrac;
    const bandsToSweep = [primaryBand];
    const fullBand = bandOf(fullYTop, fullYBottom);
    if (fullBand.length !== primaryBand.length ||
        fullBand[0] !== primaryBand[0] || fullBand[fullBand.length - 1] !== primaryBand[primaryBand.length - 1]) {
      bandsToSweep.push(fullBand);
    }
    step("ruler-band-plan", {
      yTop: Math.round(yTop), yBottom: Math.round(yBottom),
      step: RULER_BAND.step, rows: primaryBand.length,
      fallbackRows: bandsToSweep.length > 1 ? fullBand.length : 0,
    });

    // --- Phase 1: find the comp.time-active y -------------------------
    const hits = [];
    const probes = [];
    // Live reference: a mid-sweep throw must not lose the probes already
    // recorded (run6 died on a comp.time timeout with ySweep=null).
    evidence.ySweep = probes;
    const CONSECUTIVE_YIELD_ABORT = 8;
    const CONSECUTIVE_PROBE_ERROR_ABORT = 2;
    let sweepErrorAbort = null;
    for (const [bandIndex, band] of bandsToSweep.entries()) {
    let consecutiveYields = 0;
    let consecutiveProbeErrors = 0;
    // Fallback probes widen x as well as y: a mis-localized panel rect
    // can leave the drag inside the layer-name column, where horizontal
    // movement selects layers instead of scrubbing the ruler.
    const bandFromX = bandIndex === 0 ? sweepFromX : fallbackSweepFromX;
    const bandToX = bandIndex === 0 ? sweepToX : fallbackSweepToX;
    if (bandIndex > 0) {
      step("y-sweep-fallback", {
        reason: "localized band produced no hits; sweeping full window band",
        bandRows: band.length,
        sweepFromX: Math.round(bandFromX), sweepToX: Math.round(bandToX),
      });
    }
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
      const midX = (bandFromX + bandToX) / 2;
      const top = freshTopmostAt(midX, y);
      const rec = { y: Math.round(y), frontmostAttested: fm.attested, topAtMid: top };
      if (top !== null && top.pid !== target.pid) {
        rec.yielded = "foreign-window-topmost";
        probes.push(rec);
        consecutiveYields += 1;
        step(`probe-y${Math.round(y)}-yield`, rec);
        continue;
      }
      consecutiveYields = 0;
      try {
        const before = await tNow();
        rec.timeBefore = before;
        sessionDrag(target.session, { x: bandFromX, y }, { x: bandToX, y }, 8);
        await sleep(400);
        const after = await tNow();
        rec.timeAfter = after;
        rec.deltaFrames = after.frame - before.frame;
        consecutiveProbeErrors = 0;
      } catch (error) {
        rec.error = String(error?.message ?? error).slice(0, 200);
        consecutiveProbeErrors += 1;
      }
      probes.push(rec);
      if (rec.deltaFrames !== undefined && rec.deltaFrames !== 0) {
        hits.push(rec);
        step(`probe-y${Math.round(y)}-hit`, { y: rec.y, deltaFrames: rec.deltaFrames });
      }
      if (consecutiveProbeErrors >= CONSECUTIVE_PROBE_ERROR_ABORT) {
        sweepErrorAbort = `comp.time unresponsive after ${consecutiveProbeErrors} probes: ${rec.error}`;
        step("y-sweep-abort", {
          reason: "comp.time probe errors on consecutive rows",
          consecutiveProbeErrors,
          probedRows: probes.length,
          lastError: rec.error,
        });
        break;
      }
    }
    if (hits.length > 0 || sweepErrorAbort !== null) break;
    }
    if (sweepErrorAbort !== null) {
      evidence.outcome = "failed";
      evidence.reason = sweepErrorAbort.slice(0, 400);
      try {
        const failShot = outPath.replace(/\.json$/, "-failure.png");
        execFileSync("/usr/sbin/screencapture", ["-x", failShot], { timeout: 15_000 });
        step("failure-capture", { path: failShot });
      } catch { /* best effort */ }
      return;
    }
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
    if (rulerFrame === null) {
      evidence.outcome = "mechanism-absent";
      evidence.reason = "click probe did not resolve the time origin";
    } else {
      // --- Phase 4: production ae.timeline().scrub --------------------
      // The asserted path. The ruler request is built exactly as a
      // consumer must: the measured visible-ruler rect plus the
      // calibrated axis through rulerGeometryForRect (re-exported from
      // dist/api/scene/timeline.js). Pane titles are tried in order — the
      // host's UI language decides which one AE vends.
      const { rulerGeometryForRect } = await import(distApiTimeline);
      const axis = {
        originX: evidence.calibration.originX,
        framesPerPx,
      };
      const ruler = rulerGeometryForRect(
        {
          x: rulerFrame.x,
          y: rulerFrame.y,
          width: rulerFrame.width,
          height: rulerFrame.height,
        },
        axis,
      );
      const durationFrames = evidence.calibration.durationFrames;
      const targetFrame = Math.round(durationFrames * 0.6);
      step("scrub-request", {
        comp: compName,
        frame: targetFrame,
        ruler,
        axis,
        capabilities: ae.timelineCapabilities(),
      });
      ensureFrontmost();
      const paneTitles = ["タイムライン", "Timeline"];
      let scrubResult = null;
      let lastError = null;
      for (const title of paneTitles) {
        try {
          const timeline = ae.timeline({ pane: { title } });
          scrubResult = await timeline.scrub({
            comp: compName,
            frame: targetFrame,
            ruler,
          });
          step("scrub-result", { locatorTitle: title, result: scrubResult });
          break;
        } catch (error) {
          lastError = error;
          step("scrub-attempt-error", {
            locatorTitle: title,
            name: error?.name ?? null,
            code: error?.code ?? null,
            message: String(error?.message ?? error).slice(0, 300),
          });
        }
      }
      if (scrubResult === null) {
        evidence.outcome = "failed";
        evidence.reason =
          "ae.timeline().scrub threw for every locator: " +
          String(lastError?.message ?? lastError).slice(0, 300);
      } else {
        evidence.scrub = scrubResult;
        const after = await tNow();
        evidence.independentReadback = after;
        const landed = scrubResult.observedFrame;
        const ok =
          scrubResult.verdict === "performed" &&
          scrubResult.withinTolerance === true &&
          landed !== null &&
          Math.abs(landed - targetFrame) <= 1 &&
          Math.abs(after.frame - targetFrame) <= 1;
        evidence.outcome = ok
          ? "verified"
          : scrubResult.verdict === "refused"
            ? "refused"
            : "indeterminate";
        evidence.reason = ok
          ? `production ae.timeline().scrub landed comp.time ${after.frame} ` +
            `for requested frame ${targetFrame} (verdict ${scrubResult.verdict})`
          : `production scrub verdict=${scrubResult.verdict} ` +
            `withinTolerance=${scrubResult.withinTolerance} ` +
            `observedFrame=${landed} independent=${after.frame} ` +
            `target=${targetFrame}` +
            (scrubResult.refusal !== null
              ? ` refusal=${scrubResult.refusal.code}: ${scrubResult.refusal.reason}`
              : "");
      }
    }
  } catch (error) {
    evidence.outcome = "failed";
    evidence.reason = String(error?.message ?? error).slice(0, 400);
    // A "modal window may be blocking" failure is undiagnosable after
    // the fact — capture the screen while the modal (if any) is still up.
    try {
      const failShot = outPath.replace(/\.json$/, "-failure.png");
      execFileSync("/usr/sbin/screencapture", ["-x", failShot], { timeout: 15_000 });
      step("failure-capture", { path: failShot });
    } catch { /* best effort */ }
  } finally {
    if (ae !== null) {
      try {
        await ae.close({ unsavedChanges: "discard" });
        step("closed", {});
      } catch (error) {
        step("close-error", { error: String(error?.message ?? error).slice(0, 300) });
      }
    }
    // Postflight + emit live in finally: early `return`s inside try
    // still record the residual-process census (run5 emitted without
    // it when "no framed owned window" returned early).
    evidence.postflight = { remainingInScopePids: inScopeAEPids(install) };
    emit(evidence, outPath);
    console.log(`outcome: ${evidence.outcome}`);
  }
}

main().catch((error) => {
  console.error(`poc-timeline-scrub-verify: ${error?.stack ?? error}`);
  process.exit(1);
});
