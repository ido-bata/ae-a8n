#!/usr/bin/env node
/**
 * Issue #509 / goal G3 real-host probe: does the SkyLight channel
 * (`SLEventPostToPid` + stamped fields + window-local location +
 * optional SLPSPostEventRecordTo focus record — the recipe cua-driver
 * measured working for background delivery) reach AE 2027's normal
 * main window where the public `CGEventPostToPid` channel proved
 * mechanism-absent (PR #574)? Oracle is unchanged: `comp.time` DOM
 * readback plus window-capture pixel diff, over the same census-verified
 * probe bands as poc-timeline-scrub.mjs.
 *
 * What it does, in order:
 *   1. refuses to run when the target install already has an in-scope
 *      AE (an owned launch would attach to it — never done here);
 *   2. launches owned AE, resolves the recovery target, lists windows
 *      through `window-ops state` and picks the main window;
 *   3. opens a project, creates a known comp (scripting setup only —
 *      never the asserted path), resolves the Timeline docked pane;
 *   4. probes candidate ruler y-offsets inside the pane top strip with
 *      SkyLight `input-sky` click/drag gestures across a channel
 *      matrix (sky+focus / sky / public-stamped / sky-origin0),
 *      reading `comp.time` after each — recording which channel and
 *      geometry (if any) moves the current-time indicator;
 *   5. once a working strip is found, calibrates px/frame empirically
 *      and attempts a tolerance-checked scrub to a computed target
 *      frame;
 *   6. closes the owned instance, runs a postflight census, and only
 *      then emits the evidence file.
 *
 * Every drag coordinate derives from the freshly resolved pane frame —
 * never from memory. Before each segment the census topmost window at
 * the drag's endpoints is recorded; a foreign topmost aborts the probe
 * (recorded, not forced). No key is ever posted.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc-timeline-sky.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/timeline-sky-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const SKY_HELPER = "/tmp/ae-a8n-poc-input-sky";
const SKY_SWIFT = join(here, "isolated-session", "input-sky.swift");
const DRAG_HELPER = "/tmp/ae-a8n-poc-input-drag";
const DRAG_SWIFT = join(here, "isolated-session", "input-drag.swift");
const POST_HELPER = "/tmp/ae-a8n-poc-input-post";
const POST_SWIFT = join(here, "isolated-session", "input-post.swift");

function fail(message) {
  console.error(`poc-timeline-sky: ${message}`);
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
    launchPollMs: 1_000,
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
    else if (arg === "--launch-poll-ms") options.launchPollMs = Number(argv[++i]);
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

function ensureDragHelper() {
  if (existsSync(DRAG_HELPER)) return DRAG_HELPER;
  execFileSync("swiftc", ["-O", DRAG_SWIFT, "-o", DRAG_HELPER], { timeout: 180_000 });
  return DRAG_HELPER;
}

function ensureSkyHelper() {
  if (existsSync(SKY_HELPER)) return SKY_HELPER;
  execFileSync("swiftc", ["-O", SKY_SWIFT, "-o", SKY_HELPER], { timeout: 180_000 });
  return SKY_HELPER;
}

function ensurePostHelper() {
  if (existsSync(POST_HELPER)) return POST_HELPER;
  execFileSync("swiftc", ["-O", POST_SWIFT, "-o", POST_HELPER], { timeout: 180_000 });
  return POST_HELPER;
}

/** One input-post segment inside the target GUI session; JSON receipt. */
function postKey(session, helper, pid, keyName, mods = "") {
  const args = [
    "to-pid", String(pid),
    "key", "press", "--key", keyName,
  ];
  if (mods !== "") args.push("--mods", mods);
  const result = runInSession(session, helper, args, { timeoutMs: 15_000 });
  if (result.status !== 0) {
    throw new Error(`input-post key exit ${result.status}: ${(result.stderr || result.stdout).slice(0, 200)}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { raw: result.stdout.slice(0, 200) };
  }
}

/** One input-sky gesture inside the target GUI session; JSON receipt. */
function skyRun(session, helper, pid, windowId, origin, args) {
  const result = runInSession(session, helper, [
    ...args,
    "--pid", String(pid),
    "--window", String(windowId),
    "--origin", `${Math.round(origin.x)},${Math.round(origin.y)}`,
  ], { timeoutMs: 30_000 });
  if (result.status !== 0) {
    throw new Error(`input-sky exit ${result.status}: ${(result.stderr || result.stdout).slice(0, 200)}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { raw: result.stdout.slice(0, 200) };
  }
}

/** Stamped click at a point through the SkyLight channel. */
function skyClick(session, helper, pid, windowId, origin, point, opts = {}) {
  const args = ["click", "--x", String(Math.round(point.x)), "--y", String(Math.round(point.y))];
  if (opts.route !== undefined) args.push("--route", opts.route);
  if (opts.focus === true) args.push("--focus");
  return skyRun(session, helper, pid, windowId,
    opts.originZero === true ? { x: 0, y: 0 } : origin, args);
}

/** One input-drag segment on a named tap (session = proven #427 channel). */
function tapSegment(session, helper, tap, action, x, y) {
  const result = runInSession(session, helper, [
    action, "--x", String(Math.round(x)), "--y", String(Math.round(y)), "--tap", tap,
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

/** Session/HID-tap click/drag via input-drag segments. */
function tapClick(session, helper, tap, point) {
  tapSegment(session, helper, tap, "press", point.x, point.y);
  // A bare press+release pair does not register as a click with
  // AppKit (measured on real AE 2027: press/move/release selects a
  // comp layer, press/release alone does not). One interpolated move
  // makes the gesture a real click.
  tapSegment(session, helper, tap, "move", point.x + 1, point.y + 1);
  tapSegment(session, helper, tap, "release", point.x + 1, point.y + 1);
  return { channel: `${tap}-tap` };
}
function tapDrag(session, helper, tap, from, to, steps = 8) {
  tapSegment(session, helper, tap, "press", from.x, from.y);
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    tapSegment(session, helper, tap, "move", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
  }
  tapSegment(session, helper, tap, "release", to.x, to.y);
  return { channel: `${tap}-tap`, steps };
}

/** Stamped press-drag-release through the SkyLight channel. */
function skyDrag(session, helper, pid, windowId, origin, from, to, opts = {}) {
  const args = [
    "drag",
    "--from", `${Math.round(from.x)},${Math.round(from.y)}`,
    "--to", `${Math.round(to.x)},${Math.round(to.y)}`,
    "--steps", String(opts.steps ?? 12),
    "--step-ms", String(opts.stepMs ?? 16),
  ];
  if (opts.route !== undefined) args.push("--route", opts.route);
  if (opts.focus === true) args.push("--focus");
  return skyRun(session, helper, pid, windowId,
    opts.originZero === true ? { x: 0, y: 0 } : origin, args);
}

/** The census window topmost at a point (z-order front-to-back). */
function topmostAt(census, x, y) {
  if (!census.available) return null;
  for (const w of census.windows) {
    const b = w.bounds;
    // Desktop-level windows (negative CGWindowLayer — wallpaper, Dock)
    // are behind every app window; they must never win "topmost".
    if (b === null || w.onScreen === false || (w.layer ?? 0) < 0) continue;
    if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) {
      return { pid: w.pid, windowNumber: w.windowNumber ?? null, layer: w.layer ?? null, onScreen: w.onScreen, name: w.name ?? null, owner: w.owner ?? null };
    }
  }
  return null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const outDir = dirname(outPath);

  const evidence = {
    schema: "a8n.poc-timeline-sky/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 500)}`);
  };

  const install = resolveInstall(process.platform, { installDir: options.install });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason =
      `${preexisting.length} in-scope instance(s) already running; ` +
      "an owned launch would attach to them, which this PoC never does";
    emit(evidence, outPath);
    return;
  }

  const skyHelper = ensureSkyHelper();
  step("sky-helper", { path: skyHelper });
  const dragHelper = ensureDragHelper();
  step("drag-helper", { path: dragHelper });
  const postHelper = ensurePostHelper();
  step("post-helper", { path: postHelper });

  const transport = new api.ScriptInvocationTransport({ install });
  const launchOptions = {
    transport,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  };
  if (options.sessionRoot !== undefined) launchOptions.sessionRoot = options.sessionRoot;

  const appPath = install.executable.replace(/\/Contents\/MacOS\/.*/, "");
  const activateApp = () => {
    try {
      execFileSync("/usr/bin/osascript", [
        "-e",
        `tell application "${appPath}" to activate`,
      ], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  };

  // Sanctioned dialog handling — identical posture to poc-element-drag-427:
  // only a measured auto-safe class may be pressed; everything else is
  // recorded and left blocking.
  const dialogRecovery = (() => {
    const session = transport.targetSession;
    if (session === null || session.kind !== "Aqua") return null;
    try {
      return api.createHostRecovery({
        target: { platform: "darwin", session },
        pid: () => transport.recoveryTargetPid(),
        verifyProcess: (pid) => transport.recoveryTargetPid() === pid,
        screenshotDir: join(outDir, "recovery"),
      });
    } catch {
      return null;
    }
  })();
  const observeDialogs = async (tag) => {
    if (dialogRecovery === null) return;
    try {
      const outcome = await dialogRecovery.attempt({
        requestId: `poc-timeline-sky-${tag}`,
        method: "session.launch",
        timeoutMs: options.readinessTimeoutMs,
      });
      if (
        outcome.recovered === true ||
        outcome.outcome === "quarantined" ||
        outcome.window !== undefined
      ) {
        step(`dialog-${tag}`, {
          recovered: outcome.recovered,
          outcome: outcome.outcome ?? null,
          code: outcome.code ?? null,
          dialogTier: outcome.dialogTier ?? null,
          window: outcome.window ?? null,
        });
      }
    } catch (error) {
      step(`dialog-${tag}-error`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const t0 = Date.now();
  let launchSettled = false;
  const launchPromise = AfterEffects.launch(launchOptions).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  launchPromise.then(() => { launchSettled = true; });
  const sampleDeadline = t0 + options.timeoutMs + 60_000;
  while (!launchSettled && Date.now() < sampleDeadline) {
    const won = await Promise.race([
      launchPromise.then(() => "settled"),
      sleep(options.launchPollMs).then(() => "tick"),
    ]);
    if (won === "settled") break;
    await observeDialogs("launch-poll");
  }
  const launchOutcome = await launchPromise;
  if (!launchOutcome.ok) {
    await observeDialogs("launch-failed");
    evidence.outcome = "failed";
    evidence.reason = "AfterEffects.launch did not complete";
    evidence.launchError = String(launchOutcome.error?.message ?? launchOutcome.error).slice(0, 400);
    emit(evidence, outPath);
    return;
  }

  let ae = null;
  try {
    ae = launchOutcome.value;
    const target = ae.recoveryTarget();
    if (target === null) {
      evidence.outcome = "failed";
      evidence.reason = "recoveryTarget() is null";
      return;
    }
    step("launch", { pid: target.pid, sessionKind: target.session.kind });
    await sleep(5000);
    activateApp();
    await observeDialogs("post-launch");

    // --- Project + comp setup (scripting only). ---
    if (options.project !== undefined) {
      await ae.openProject(resolve(options.project), { unsavedChanges: "discard" });
      step("open-project", { path: options.project });
    }
    const project = await ae.project();
    const compName = `poc-scrub-${Date.now().toString(36)}`;
    const comp = await project.createComp({
      name: compName,
      width: 320,
      height: 240,
      duration: 10,
      frameRate: 30,
    });
    step("create-comp", { name: compName });
    const compInfo = await comp.info();
    step("comp-info", compInfo);
    // The timeline drives the ACTIVE comp — make ours the viewer's active
    // item so a real scrub moves `comp.time` for this comp.
    try {
      await comp.openInViewer();
      step("open-in-viewer", { name: compName });
    } catch (error) {
      step("open-in-viewer-error", { error: String(error?.message ?? error).slice(0, 200) });
    }

    // --- Window listing → main window → Timeline pane. ---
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
      activateApp();
      await sleep(2000);
      await observeDialogs("window-poll");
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
      return;
    }
    step("main-window", { title: main.title, frame: main.frame, attribution: main.attribution });

    // Park the owned main window at a known on-screen position — AE
    // restores its last frame across launches and it had drifted
    // partially offscreen, which would put probe coordinates outside
    // the visible display. `move` is the #563-cleared windowOps class.
    let probeFrame = main.frame;
    try {
      const wops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
      const moved = await wops.move({ x: 80, y: 60 });
      const afterFrame = moved?.after?.window?.frame ?? null;
      step("window-park", { verdict: moved?.verdict ?? null, frame: afterFrame });
      if (afterFrame !== null) probeFrame = afterFrame;
    } catch (error) {
      step("window-park-error", { error: String(error?.message ?? error).slice(0, 200) });
    }

    // windowNumber for the docked-pane parent locator.
    const censusForNumber = censusFn();
    const f = probeFrame;
    const wn = censusForNumber.available
      ? censusForNumber.windows.find((w) =>
          w.pid === target.pid && w.bounds !== null &&
          Math.abs(w.bounds.x - f.x) <= 8 && Math.abs(w.bounds.y - f.y) <= 8 &&
          Math.abs(w.bounds.width - f.width) <= 8 && Math.abs(w.bounds.height - f.height) <= 8)
          ?.windowNumber ?? null
      : null;
    step("main-window-number", { windowNumber: wn });

    // Production pane resolution attempt — recorded honestly. On real AE
    // the System Events `UI elements` walk reports no-root (#406-class
    // non-vend); the probe below therefore falls back to census geometry.
    let resolution = null;
    let paneFrame = null;
    try {
      const pane = ae.dockedPane({
        pane: { title: "Timeline", titleMatch: "contains" },
        parent: wn === null ? {} : { windowNumber: wn },
      });
      resolution = await pane.identify();
      paneFrame = resolution.pane?.frame ?? resolution.target?.surface?.frame ?? null;
      step("timeline-pane", {
        frame: paneFrame,
        attribution: resolution.target?.surface?.attribution ?? null,
      });
    } catch (error) {
      step("timeline-pane-unresolved", {
        error: String(error?.message ?? error).slice(0, 300),
        note: "System Events UI-elements walk cannot see AE's window tree (#406-class); probe falls back to census geometry",
      });
    }

    // --- Preconditions measured on real AE 2027 -------------------------
    // Two failure modes explained every earlier mechanism-absent run:
    //   1. The Timeline panel was a hidden tab in this workspace — no
    //      timeline surface existed for events to hit. Open it through
    //      the Window menu and verify the checkmark.
    //   2. Session-tap gestures posted while a DIFFERENT app is
    //      frontmost are eaten as click-through activation. Every
    //      gesture below re-asserts activation and requires the
    //      window-ops listing to attest frontmostPid === target.pid.
    const aePid = target.pid;
    const osascriptIn = (source) => {
      try {
        return execFileSync("/usr/bin/osascript", ["-e", source], { timeout: 20_000 }).toString().trim();
      } catch (error) {
        return `ERROR ${String(error?.message ?? error).slice(0, 160)}`;
      }
    };
    const windowMenuProbe = `
      tell application "System Events" to tell (first application process whose unix id is ${aePid})
        repeat with mbi in (menu bar items of menu bar 1)
          try
            repeat with mi in (menu items of menu 1 of mbi)
              try
                set nm to name of mi
                if nm contains "Timeline" or nm contains "タイムライン" then
                  set mk to ""
                  try
                    set mk to (value of attribute "AXMenuItemMarkChar" of mi) as text
                  end try
                  return (name of mbi) & "||" & nm & "||" & mk
                end if
              end try
            end repeat
          end try
        end repeat
        return "NONE"
      end tell`;
    const windowMenuClick = `
      tell application "System Events" to tell (first application process whose unix id is ${aePid})
        repeat with mbi in (menu bar items of menu bar 1)
          try
            repeat with mi in (menu items of menu 1 of mbi)
              try
                set nm to name of mi
                if nm contains "Timeline" or nm contains "タイムライン" then
                  click mi
                  return "CLICKED"
                end if
              end try
            end repeat
          end try
        end repeat
        return "NONE"
      end tell`;
    let timelineMenu = osascriptIn(windowMenuProbe);
    step("timeline-menu-state", { state: timelineMenu });
    if (!timelineMenu.includes("||✓") && !timelineMenu.includes("||✔")) {
      if (timelineMenu !== "NONE" && !timelineMenu.startsWith("ERROR")) {
        step("timeline-menu-open", { click: osascriptIn(windowMenuClick) });
        await sleep(1500);
        timelineMenu = osascriptIn(windowMenuProbe);
        step("timeline-menu-state-after", { state: timelineMenu });
      }
    }

    const ensureFrontmost = () => {
      activateApp();
      try {
        const listing = surfaceOps.observeWindows();
        return {
          frontmostPid: listing.frontmostPid ?? null,
          attested: listing.frontmostPid === target.pid,
        };
      } catch {
        return { frontmostPid: null, attested: false };
      }
    };
    step("frontmost-initial", ensureFrontmost());

    // Probe domain: the resolved pane frame when available, else the
    // whole main window (the Timeline dock's position in this workspace
    // is itself unverified — the grid finds it empirically).
    const probeRegion = paneFrame ?? {
      x: probeFrame.x,
      y: probeFrame.y,
      width: probeFrame.width,
      height: probeFrame.height,
    };
    step("probe-region", { paneFrame, probeRegion });
    // Layout evidence: capture the owned window so probe bands can be
    // read back against what was actually on screen. The pre-probe
    // capture doubles as the pixel-diff baseline: comp.time is the
    // semantic oracle, but a pixel change is independent evidence that
    // a posted event reached the window's rendered content.
    const capturePath = join(outDir, "timeline-sky-window.png");
    try {
      execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l", String(wn ?? ""), capturePath], { timeout: 30_000 });
      step("window-capture", { path: capturePath });
    } catch (error) {
      step("window-capture-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    let baselinePng = null;
    try {
      baselinePng = readFileSync(capturePath);
    } catch {
      baselinePng = null;
    }
    const captureNow = (name) => {
      if (baselinePng === null || wn === null) return null;
      const p = join(outDir, `probe-${name}.png`);
      try {
        execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l", String(wn), p], { timeout: 30_000 });
        const bytes = readFileSync(p);
        return { path: p, changed: !bytes.equals(baselinePng) };
      } catch {
        return null;
      }
    };

    const tNow = async () => {
      const t = await comp.time();
      return { seconds: t.time, frame: t.frame };
    };
    const before = await tNow();
    step("comp-time-before", before);
    await observeDialogs("pre-probe");
    // --- Channel matrix over the probe bands --------------------------
    // Variants isolate the cua recipe's components on real AE:
    //   sky+focus : SLEventPostToPid + all stamps + window-local + focus record
    //   sky       : same minus the SLPSPostEventRecordTo focus record
    //   public    : CGEventPostToPid carrying the same stamps/window-local
    //   sky+origin0: SkyLight route with a screen-point window-location
    //               stamp (pre-macOS-27 semantics) — ablation for the
    //               window-local coordinate hypothesis
    // The surface that actually receives the gesture is the census
    // window topmost at the press point — measured on the first run:
    // the Timeline strip is covered by AE window 481 (layer 3), not the
    // main window 478. Stamping the main window id delivered events to
    // the wrong NSWindow. Resolve per-probe: window id + bounds origin
    // of the topmost owned row at `from`.
    const censusRowByNumber = (c, windowNumber) =>
      c.available ? c.windows.find((w) => w.windowNumber === windowNumber && w.bounds !== null) ?? null : null;
    const mainRow = censusRowByNumber(censusFn(), wn);
    const fallbackOrigin = mainRow ? { x: mainRow.bounds.x, y: mainRow.bounds.y } : { x: probeFrame.x, y: probeFrame.y };
    step("window-origin", { fallbackOrigin, mainWindowNumber: wn, probeFrame });

    const variants = [
      { name: "sky-focus", kind: "sky", opts: { route: "sky", focus: true } },
      { name: "sky", kind: "sky", opts: { route: "sky" } },
      { name: "public-stamped", kind: "sky", opts: { route: "public" } },
      { name: "session-tap", kind: "tap", tap: "session", opts: {} },
      { name: "hid-tap", kind: "tap", tap: "hid", opts: {} },
    ];

    // Probe zone covers the lower ~65% of the window: measured on real
    // AE 2027 the docked Timeline's layer rows sit around 55-65% of the
    // window height — the old bottom-38% zone started BELOW the panel.
    const probeZone = {
      x: probeRegion.x,
      y: probeRegion.y + probeRegion.height * 0.30,
      width: probeRegion.width,
      height: probeRegion.height * 0.68,
    };
    step("probe-zone", { probeRegion, probeZone });
    try {
      const cOwned = censusFn();
      if (cOwned.available) {
        step("owned-census", {
          windows: cOwned.windows
            .filter((w) => w.pid === target.pid)
            .map((w) => ({ windowNumber: w.windowNumber ?? null, name: w.name ?? null, owner: w.owner ?? null, layer: w.layer ?? null, onScreen: w.onScreen, bounds: w.bounds })),
        });
      }
    } catch (error) {
      step("owned-census-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    const probes = [];
    const rows_ = 16;
    let probeAbort = null;
    try {
    for (const variant of variants) {
      for (let i = 0; i < rows_; i += 1) {
        const y = probeZone.y + (probeZone.height * (i + 0.5)) / rows_;
        // Widest x-run at this y where the topmost window belongs to the
        // owned pid — same census-verified geometry as the scrub PoC.
        const runs = [];
        let runStart = null;
        let lastOwnedX = null;
        // Runs are per census window, not per pid: AE tiles its panels
        // as separate CGWindows (measured: the Timeline strip sits on a
        // layer-3 child window, not the layer-0 main window). A drag
        // must stay inside ONE window or the stamped window id and the
        // window-local coordinates disagree with the surface under `to`.
        const bandCensus = censusFn();
        const windowRuns = new Map();
        for (let x = probeZone.x; x <= probeZone.x + probeZone.width; x += 16) {
          const top = topmostAt(bandCensus, x, y);
          const owned = top !== null && top.pid === target.pid && top.windowNumber !== null;
          const key = owned ? String(top.windowNumber) : null;
          if (key !== null) {
            if (!windowRuns.has(key)) windowRuns.set(key, { wnum: top.windowNumber, start: null, last: null });
            const wr = windowRuns.get(key);
            if (wr.start === null) wr.start = x;
            wr.last = x;
          }
        }
        for (const wr of windowRuns.values()) {
          runs.push({ x0: wr.start, x1: wr.last, windowNumber: wr.wnum });
        }
        runs.sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0));
        const best = runs[0];
        const record = { variant: variant.name, band: i, y, runs: runs.slice(0, 4) };
        if (best === undefined || best.x1 - best.x0 < 200) {
          record.skipped = "no owned topmost x-run >= 200pt at this y";
          probes.push(record);
          continue;
        }
        const dragX0 = best.x0 + (best.x1 - best.x0) * 0.55;
        const dragX1 = best.x1 - 12;
        const from = { x: dragX0, y };
        const to = { x: dragX1, y };
        record.from = from;
        record.to = to;
        const censusBefore = censusFn();
        const topFrom = topmostAt(censusBefore, from.x, from.y);
        const topTo = topmostAt(censusBefore, to.x, to.y);
        const ownedAtEndpoints =
          topFrom !== null && topTo !== null && topFrom.pid === target.pid && topTo.pid === target.pid &&
          best.windowNumber !== undefined &&
          topFrom.windowNumber === best.windowNumber && topTo.windowNumber === best.windowNumber;
        record.topFrom = topFrom;
        record.topTo = topTo;
        record.ownedAtEndpoints = ownedAtEndpoints;
        if (!ownedAtEndpoints) {
          record.skipped = "endpoints not topmost-owned; probe refused";
          probes.push(record);
          continue;
        }
        // Address the gesture to the window topmost at the press point.
        const gestureWindowNumber = best.windowNumber ?? topFrom.windowNumber ?? wn;
        const gestureRow = censusRowByNumber(censusFn(), gestureWindowNumber);
        const gestureOrigin = gestureRow
          ? { x: gestureRow.bounds.x, y: gestureRow.bounds.y }
          : fallbackOrigin;
        record.gestureWindow = { windowNumber: gestureWindowNumber, origin: gestureOrigin, bounds: gestureRow?.bounds ?? null };
        // Frontmost attestation immediately before posting: a gesture
        // sent while another app is active is consumed as a
        // click-through activation and never reaches the window
        // content. Recorded per probe so a miss is attributable.
        record.frontmost = ensureFrontmost();
        // Click probe: a click on the time ruler/CTI sets comp.time
        // immediately and localizes the scrub surface without a drag.
        const clickAt = { x: (from.x + to.x) / 2, y };
        const beforeProbe = await tNow();
        try {
          record.clickReceipt = variant.kind === "tap"
            ? tapClick(target.session, dragHelper, variant.tap, clickAt)
            : skyClick(target.session, skyHelper, target.pid, gestureWindowNumber, gestureOrigin, clickAt, variant.opts);
          await sleep(400);
          const afterClick = await tNow();
          record.timeAfterClick = afterClick;
          record.clickDeltaFrames = afterClick.frame - beforeProbe.frame;
        } catch (error) {
          record.clickError = String(error?.message ?? error).slice(0, 200);
        }
        record.pixelsAfterClick = captureNow(`${variant.name}-band${i}-click`);
        const beforeDrag = await tNow();
        try {
          record.dragReceipt = variant.kind === "tap"
            ? tapDrag(target.session, dragHelper, variant.tap, from, to, 8)
            : skyDrag(target.session, skyHelper, target.pid, gestureWindowNumber, gestureOrigin, from, to, variant.opts);
        } catch (error) {
          record.error = String(error?.message ?? error).slice(0, 300);
          probes.push(record);
          continue;
        }
        await sleep(400);
        try {
          record.timeAfter = await tNow();
          record.deltaFrames = record.timeAfter.frame - beforeDrag.frame;
        } catch (error) {
          record.timeError = String(error?.message ?? error).slice(0, 200);
        }
        record.pixelsAfterDrag = captureNow(`${variant.name}-band${i}-drag`);
        probes.push(record);
        step(`probe-${variant.name}-band${i}`, {
          y: Math.round(y),
          clickDeltaFrames: record.clickDeltaFrames ?? null,
          deltaFrames: record.deltaFrames ?? null,
          skyAvailable: record.dragReceipt?.skyAvailable ?? null,
          focusRecord: record.dragReceipt?.focusRecord ?? null,
        });
      }
    }
    } catch (error) {
      probeAbort = String(error?.message ?? error).slice(0, 400);
      step("probe-abort", { error: probeAbort });
      try { await observeDialogs("probe-abort"); } catch {}
    }
    evidence.probeAbort = probeAbort;
    evidence.probes = probes;

    const summary = {};
    for (const variant of variants) {
      const rows = probes.filter((p) => p.variant === variant.name);
      const working = rows.filter((p) => typeof p.deltaFrames === "number" && Math.abs(p.deltaFrames) > 0.5);
      const clickWorking = rows.filter((p) => typeof p.clickDeltaFrames === "number" && Math.abs(p.clickDeltaFrames) > 0.5);
      const anyPixel = rows.some((p) => p.pixelsAfterClick?.changed === true || p.pixelsAfterDrag?.changed === true);
      summary[variant.name] = {
        probes: rows.length,
        workingCount: working.length,
        workingBands: working.map((p) => p.band),
        clickWorkingCount: clickWorking.length,
        clickWorkingBands: clickWorking.map((p) => p.band),
        anyPixelChange: anyPixel,
      };
    }
    step("probe-summary", summary);
    evidence.channelSummary = summary;

    // --- Calibrated scrub on the best working strip --------------------
    let scrub = null;
    const allWorking = probes.filter((p) => typeof p.deltaFrames === "number" && Math.abs(p.deltaFrames) > 0.5);
    if (allWorking.length > 0) {
      const best = allWorking.reduce((a, b) => (Math.abs(b.deltaFrames) > Math.abs(a.deltaFrames) ? b : a));
      const variant = variants.find((v) => v.name === best.variant);
      const y = best.from.y;
      const bestWindowNumber = best.gestureWindow?.windowNumber ?? wn;
      const bestOrigin = best.gestureWindow?.origin ?? fallbackOrigin;
      const mid = await tNow();
      const calFrom = { x: best.to.x, y };
      const calTo = { x: best.to.x + 60, y };
      const topCal = topmostAt(censusFn(), calTo.x, calTo.y);
      if (topCal !== null && topCal.pid === target.pid) {
        try {
          if (variant.kind === "tap") {
            tapDrag(target.session, dragHelper, variant.tap, calFrom, calTo, 8);
          } else {
            skyDrag(target.session, skyHelper, target.pid, bestWindowNumber, bestOrigin, calFrom, calTo, variant.opts);
          }
          await sleep(400);
          const mid2 = await tNow();
          const dFrames = mid2.frame - mid.frame;
          const pxPerFrame = dFrames !== 0 ? 60 / dFrames : null;
          step("calibration", { variant: best.variant, fromFrame: mid.frame, toFrame: mid2.frame, dFrames, pxPerFrame });
          if (pxPerFrame !== null && Number.isFinite(pxPerFrame)) {
            const targetFrame = mid2.frame + 20;
            const dx = 20 * Math.abs(pxPerFrame) * (dFrames > 0 ? 1 : -1);
            const scrubFrom = { x: calTo.x, y };
            const scrubTo = { x: calTo.x + dx, y };
            const topScrub = topmostAt(censusFn(), scrubTo.x, scrubTo.y);
            if (topScrub !== null && topScrub.pid === target.pid) {
              if (variant.kind === "tap") {
                tapDrag(target.session, dragHelper, variant.tap, scrubFrom, scrubTo, 12);
              } else {
                skyDrag(target.session, skyHelper, target.pid, bestWindowNumber, bestOrigin, scrubFrom, scrubTo, { ...variant.opts, steps: 16 });
              }
              await sleep(500);
              const after = await tNow();
              scrub = {
                variant: best.variant,
                band: best.band,
                y,
                targetFrame,
                requestedDx: dx,
                observedFrame: after.frame,
                deltaFromTarget: after.frame - targetFrame,
                withinTolerance1Frame: Math.abs(after.frame - targetFrame) <= 1,
              };
              step("scrub-result", scrub);
            } else {
              scrub = { skipped: "scrub target endpoint not topmost-owned", topAtRelease: topScrub };
            }
          }
        } catch (error) {
          scrub = { error: String(error?.message ?? error).slice(0, 300) };
        }
      } else {
        scrub = { skipped: "calibration endpoint not topmost-owned", topAtRelease: topCal };
      }
    }
    evidence.scrub = scrub ?? null;

    const bestVariant = Object.entries(summary)
      .filter(([, v]) => v.workingCount > 0 || v.clickWorkingCount > 0)
      .sort((a, b) => (b[1].workingCount + b[1].clickWorkingCount) - (a[1].workingCount + a[1].clickWorkingCount))[0];
    evidence.outcome = bestVariant !== undefined ? "mechanism-works" : "mechanism-absent";
    evidence.winningVariant = bestVariant?.[0] ?? null;
    evidence.reason =
      bestVariant !== undefined
        ? `SkyLight-channel variant "${bestVariant[0]}" moved comp.time on real AE 2027; ` +
          "per-variant band results and the calibrated scrub are recorded."
        : "no channel variant (sky+focus / sky / public-stamped / session-tap / hid-tap) " +
          "moved comp.time on any probed band; pixel-change flags are recorded per probe.";
  } finally {
    if (ae !== null) {
      try {
        await ae.close({ unsavedChanges: "discard" });
      } catch {
        // close failure is reported by postflight, not by this PoC
      }
    }
    step("closed", {});
  }

  // Postflight census — honest residue report.
  const post = inScopeAEPids(install);
  evidence.postflight = { remainingInScopePids: post };
  emit(evidence, outPath);
  console.log(`outcome: ${evidence.outcome}`);
}

main().catch((error) => {
  console.error(`poc-timeline-sky: ${error?.stack ?? error}`);
  process.exit(1);
});
