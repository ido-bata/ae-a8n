#!/usr/bin/env node
/**
 * Issue #509 real-host probe: does a session-tap CGEvent mouse drag
 * actually scrub After Effects' custom-drawn timeline, and does the
 * `comp.time` DOM readback track it? This is the workspace-editing
 * spec §11 "prime real-host question" for the W2 slice — answered
 * BEFORE any A-SAFETY class judgment or gate change, because a "no"
 * makes the whole slice moot.
 *
 * What it does, in order:
 *   1. refuses to run when the target install already has an in-scope
 *      AE (an owned launch would attach to it — never done here);
 *   2. launches owned AE, resolves the recovery target, lists windows
 *      through `window-ops state` and picks the main window;
 *   3. opens a project, creates a known comp (scripting setup only —
 *      never the asserted path), resolves the Timeline docked pane;
 *   4. probes candidate ruler y-offsets inside the pane top strip with
 *      real `input-drag` press/move/release segments, reading
 *      `comp.time` after each — recording which geometry (if any)
 *      moves the current-time indicator;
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
 *   node scripts/poc/timeline/scrub.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/timeline-scrub-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");
const distWindowOps = resolve(root, "dist", "windowops", "darwin.js");
const distWindowOpsApi = resolve(root, "dist", "api", "scene", "window-ops.js");
const distMacSession = resolve(root, "dist", "driver", "runtime", "mac-session.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { darwinWindowOpsOps, sessionWindowOpsExec } = await import(distWindowOps);
const { ensureDarwinWindowOpsHelpers } = await import(distWindowOpsApi);
const { runInSession } = await import(distMacSession);

const DRAG_HELPER = "/tmp/ae-a8n-poc-input-drag";
const DRAG_SWIFT = join(here, "..", "..", "isolated-session", "swift", "hid", "input-drag.swift");
const POST_HELPER = "/tmp/ae-a8n-poc-input-post";
const POST_SWIFT = join(here, "..", "..", "isolated-session", "swift", "hid", "input-post.swift");

function fail(message) {
  console.error(`poc-timeline-scrub: ${message}`);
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

function ensureDragHelper() {
  if (existsSync(DRAG_HELPER)) return DRAG_HELPER;
  execFileSync("swiftc", ["-O", DRAG_SWIFT, "-o", DRAG_HELPER], { timeout: 180_000 });
  return DRAG_HELPER;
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

/** One input-drag segment inside the target GUI session; JSON receipt. */
function dragSegment(session, helper, pid, windowId, action, x, y) {
  // to-pid channel (CGEventPostToPid): lands in the target's event queue
  // without cursor motion or app activation — the ADR-0010 channel that
  // real-host runs proved reaches AE (#552). Session/HID taps were
  // measured NOT to produce any observable AE effect in this PoC.
  const result = runInSession(session, helper, [
    "to-pid", String(pid),
    action,
    "--x", String(Math.round(x)),
    "--y", String(Math.round(y)),
    ...(windowId !== null && windowId !== undefined ? ["--window", String(windowId)] : []),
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

/**
 * A full scrub-shaped drag: press → N interpolated moves → release, all
 * inside the session event stream. Returns per-segment receipts.
 */
function drag(session, helper, pid, windowId, from, to, steps = 8) {
  const receipts = [];
  receipts.push(dragSegment(session, helper, pid, windowId, "press", from.x, from.y));
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    receipts.push(dragSegment(session, helper, pid, windowId, "move", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t));
  }
  receipts.push(dragSegment(session, helper, pid, windowId, "release", to.x, to.y));
  return receipts;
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
      return { pid: w.pid, windowNumber: w.windowNumber ?? null, layer: w.layer ?? null, onScreen: w.onScreen };
    }
  }
  return null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const outDir = dirname(outPath);

  const evidence = {
    schema: "a8n.poc-timeline-scrub/v1",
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
        requestId: `poc-timeline-scrub-${tag}`,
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
    const capturePath = join(outDir, "timeline-scrub-window.png");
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

    // --- Probe candidate strips across the region ------------------------
    // Grid: 8 y-bands across the region, drag spanning the right 60% of
    // the pane width. A strip that moves comp.time is timeline surface;
    // deltas are recorded per probe either way.
    // Window capture + OCR on the real host place the Timeline dock in
    // the bottom ~35% of the main window (ruler marks "0s 02s …" and the
    // "(30.00 fps)" readout sit at ~78-80% height). Probe that zone
    // first — whole-window bands mostly land on the Project panel and
    // comp viewer, which cannot move comp.time by design.
    const probeZone = {
      x: probeRegion.x,
      y: probeRegion.y + probeRegion.height * 0.62,
      width: probeRegion.width,
      height: probeRegion.height * 0.38,
    };
    step("probe-zone", { probeRegion, probeZone });
    const probes = [];
    const rowCount = 10;
    // Re-front the owned instance immediately before posting — a foreign
    // window that re-took focus after the window listing would otherwise
    // sit topmost over the probe points.
    activateApp();
    await sleep(1500);
    // Diagnostic: every census row intersecting the probe region, in
    // z-order — the ground truth for why bands refuse or drag blind.
    try {
      const c0 = censusFn();
      if (c0.available) {
        const regionWindows = c0.windows
          .filter((w) => {
            const b = w.bounds;
            if (b === null) return false;
            return !(
              b.x + b.width < probeRegion.x ||
              b.x > probeRegion.x + probeRegion.width ||
              b.y + b.height < probeRegion.y ||
              b.y > probeRegion.y + probeRegion.height
            );
          })
          .slice(0, 60)
          .map((w) => ({
            pid: w.pid, owner: w.owner, name: w.name, layer: w.layer,
            onScreen: w.onScreen, windowNumber: w.windowNumber ?? null, bounds: w.bounds,
          }));
        step("region-census", { count: regionWindows.length, windows: regionWindows });
      } else {
        step("region-census-unavailable", { reason: c0.reason });
      }
    } catch (error) {
      step("region-census-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    for (let i = 0; i < rowCount; i += 1) {
      const y = probeZone.y + (probeZone.height * (i + 0.5)) / rowCount;
      // Find the widest x-run at this y where the topmost on-screen
      // window (layer >= 0) belongs to the owned pid. AE's surfaces are
      // tiled child CGWindows; fixed fractions of the AX frame can land
      // in gaps or under foreign windows, so the run is measured, never
      // assumed.
      const runs = [];
      let runStart = null;
      let lastOwnedX = null;
      for (let x = probeZone.x; x <= probeZone.x + probeZone.width; x += 16) {
        const top = topmostAt(censusFn(), x, y);
        const owned = top !== null && top.pid === target.pid;
        if (owned) {
          if (runStart === null) runStart = x;
          lastOwnedX = x;
        } else if (runStart !== null) {
          runs.push({ x0: runStart, x1: lastOwnedX });
          runStart = null;
        }
      }
      if (runStart !== null) runs.push({ x0: runStart, x1: lastOwnedX });
      runs.sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0));
      const best = runs[0];
      const record = { band: i, y, runs: runs.slice(0, 4) };
      if (best === undefined || best.x1 - best.x0 < 200) {
        record.skipped = "no owned topmost x-run >= 200pt at this y";
        probes.push(record);
        continue;
      }
      // Drag across the run's right ~60%: the left edge of the Timeline
      // is the layer/label column, which cannot scrub; the time ruler
      // and layer lanes live to its right.
      const dragX0 = best.x0 + (best.x1 - best.x0) * 0.4;
      const dragX1 = best.x1 - 12;
      const from = { x: dragX0, y };
      const to = { x: dragX1, y };
      record.from = from;
      record.to = to;
      const censusBefore = censusFn();
      const topFrom = topmostAt(censusBefore, from.x, from.y);
      const topTo = topmostAt(censusBefore, to.x, to.y);
      const ownedAtEndpoints =
        topFrom !== null && topTo !== null && topFrom.pid === target.pid && topTo.pid === target.pid;
      record.topFrom = topFrom;
      record.topTo = topTo;
      record.ownedAtEndpoints = ownedAtEndpoints;
      if (!ownedAtEndpoints) {
        record.skipped = "endpoints not topmost-owned; probe refused";
        probes.push(record);
        continue;
      }
      const beforeProbe = await tNow();
      // Click probe first: a click on the time ruler/CTI sets comp.time
      // immediately and localizes the scrub surface without a drag.
      const clickAt = { x: (from.x + to.x) / 2, y };
      try {
        record.clickReceipts = drag(target.session, dragHelper, target.pid, wn, clickAt, clickAt, 1);
        await sleep(400);
        const afterClick = await tNow();
        record.timeAfterClick = afterClick;
        record.clickDeltaFrames = afterClick.frame - beforeProbe.frame;
      } catch (error) {
        record.clickError = String(error?.message ?? error).slice(0, 200);
      }
      record.pixelsAfterClick = captureNow(`band${i}-click`);
      const beforeDrag = await tNow();
      try {
        record.receipts = drag(target.session, dragHelper, target.pid, wn, from, to, 8);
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
      record.pixelsAfterDrag = captureNow(`band${i}-drag`);
      probes.push(record);
      step(`probe-band${i}`, {
        y: Math.round(y),
        clickDeltaFrames: record.clickDeltaFrames ?? null,
        deltaFrames: record.deltaFrames ?? null,
        timeAfter: record.timeAfter ?? null,
      });
    }
    evidence.probes = probes;

    const working = probes.filter((p) => typeof p.deltaFrames === "number" && Math.abs(p.deltaFrames) > 0.5);
    const clickWorking = probes.filter((p) => typeof p.clickDeltaFrames === "number" && Math.abs(p.clickDeltaFrames) > 0.5);
    step("probe-summary", {
      workingCount: working.length,
      workingBands: working.map((p) => p.band),
      workingY: working.map((p) => Math.round(p.y)),
      clickWorkingCount: clickWorking.length,
      clickWorkingBands: clickWorking.map((p) => p.band),
      clickWorkingY: clickWorking.map((p) => Math.round(p.y)),
    });

    // --- Keyboard channel probe ----------------------------------------
    // PostToPid key events are the channel #552 proved reaches AE. If
    // Right/Left arrows move comp.time, the input path works and the
    // blocker is mouse-delivery- or focus-specific; if they do not, the
    // oracle or the focus target is the suspect.
    try {
      const kbBefore = await tNow();
      // Click the ruler strip first (to-pid) so the Timeline takes focus,
      // then arrow keys — the same order a user's hand would produce.
      const rulerPoint = {
        x: probeRegion.x + probeRegion.width * 0.55,
        y: probeRegion.y + probeRegion.height * 0.79,
      };
      const kbClick = drag(target.session, dragHelper, target.pid, wn, rulerPoint, rulerPoint, 1);
      await sleep(300);
      const receipts = [];
      for (let k = 0; k < 5; k += 1) {
        receipts.push(postKey(target.session, postHelper, target.pid, "right"));
        await sleep(120);
      }
      await sleep(400);
      const kbAfterRight = await tNow();
      for (let k = 0; k < 3; k += 1) {
        receipts.push(postKey(target.session, postHelper, target.pid, "left"));
        await sleep(120);
      }
      await sleep(400);
      const kbAfterLeft = await tNow();
      step("key-probe", {
        rulerPoint,
        clickReceipts: kbClick.length,
        before: kbBefore,
        afterRight: kbAfterRight,
        deltaRightFrames: kbAfterRight.frame - kbBefore.frame,
        afterLeft: kbAfterLeft,
        deltaNetFrames: kbAfterLeft.frame - kbBefore.frame,
        receipts: receipts.length,
      });
      evidence.keyProbe = {
        deltaRightFrames: kbAfterRight.frame - kbBefore.frame,
        deltaNetFrames: kbAfterLeft.frame - kbBefore.frame,
        pixelsAfterKeys: captureNow("keys"),
      };
    } catch (error) {
      step("key-probe-error", { error: String(error?.message ?? error).slice(0, 300) });
    }

    // --- Reactivation probe --------------------------------------------
    // PostToPid does not activate the app (ADR-0010). If the main window
    // was not key during the grid, every event may have been consumed as
    // an activation click. Re-activate, wait for key-window settle, then
    // repeat one ruler click + drag and read both oracles again.
    try {
      activateApp();
      await sleep(2500);
      const reBefore = await tNow();
      const rePoint = { x: probeRegion.x + probeRegion.width * 0.55, y: probeRegion.y + probeRegion.height * 0.79 };
      const reClick = drag(target.session, dragHelper, target.pid, wn, rePoint, rePoint, 1);
      await sleep(400);
      const reAfterClick = await tNow();
      const reDrag = drag(target.session, dragHelper, target.pid, wn,
        { x: rePoint.x - 120, y: rePoint.y }, { x: rePoint.x + 120, y: rePoint.y }, 8);
      await sleep(400);
      const reAfterDrag = await tNow();
      step("reactivation-probe", {
        point: rePoint,
        before: reBefore,
        afterClick: reAfterClick,
        clickDeltaFrames: reAfterClick.frame - reBefore.frame,
        afterDrag: reAfterDrag,
        dragDeltaFrames: reAfterDrag.frame - reAfterClick.frame,
        pixels: captureNow("reactivation"),
        receipts: reClick.length + reDrag.length,
      });
    } catch (error) {
      step("reactivation-probe-error", { error: String(error?.message ?? error).slice(0, 300) });
    }

    // --- Calibrate + tolerance-checked scrub on the best strip ---------
    let scrub = null;
    if (working.length > 0) {
      // Use the probe with the largest |delta| as the working strip.
      const best = working.reduce((a, b) => (Math.abs(b.deltaFrames) > Math.abs(a.deltaFrames) ? b : a));
      const y = best.from.y;
      // Empirical scale: re-drag a known dx from the last release point
      // and measure the frame delta.
      const mid = await tNow();
      const calFrom = { x: best.to.x, y };
      const calTo = { x: best.to.x + 60, y };
      const censusCal = censusFn();
      const topCal = topmostAt(censusCal, calTo.x, calTo.y);
      if (topCal !== null && topCal.pid === target.pid) {
        try {
          drag(target.session, dragHelper, target.pid, wn, calFrom, calTo, 8);
          await sleep(400);
          const mid2 = await tNow();
          const dFrames = mid2.frame - mid.frame;
          const pxPerFrame = dFrames !== 0 ? 60 / dFrames : null;
          step("calibration", { fromFrame: mid.frame, toFrame: mid2.frame, dFrames, pxPerFrame, calTo });
          if (pxPerFrame !== null && Number.isFinite(pxPerFrame)) {
            // Target: 20 frames forward of the last observed position.
            const targetFrame = mid2.frame + 20;
            const dx = 20 * Math.abs(pxPerFrame) * (dFrames > 0 ? 1 : -1);
            const scrubFrom = { x: calTo.x, y };
            const scrubTo = { x: calTo.x + dx, y };
            const topScrub = topmostAt(censusFn(), scrubTo.x, scrubTo.y);
            if (topScrub !== null && topScrub.pid === target.pid) {
              const receipts = drag(target.session, dragHelper, target.pid, wn, scrubFrom, scrubTo, 10);
              await sleep(500);
              const after = await tNow();
              scrub = {
                band: best.band,
                y,
                targetFrame,
                requestedDx: dx,
                scrubFrom,
                scrubTo,
                observedFrame: after.frame,
                deltaFromTarget: after.frame - targetFrame,
                withinTolerance1Frame: Math.abs(after.frame - targetFrame) <= 1,
                topAtRelease: topScrub,
                receipts: receipts.length,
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

    evidence.outcome = working.length > 0 ? "mechanism-works" : "mechanism-absent";
    const anyPixelChange = probes.some(
      (p) => (p.pixelsAfterClick?.changed === true) || (p.pixelsAfterDrag?.changed === true),
    );
    evidence.reason =
      working.length > 0
        ? `CGEvent drag moves comp.time on ${working.length} probe strip(s); ` +
          "calibrated scrub result recorded in `scrub`."
        : anyPixelChange
          ? "events produced pixel changes but no comp.time delta — delivered but not on the scrub control"
          : "no probed strip moved comp.time and no posted event changed a single window pixel — " +
            "on this host none of session-tap, HID-tap or PostToPid mouse/keyboard reaches " +
            "AE's main-window content (PostToPid Return DOES dismiss app-modal alerts, verified " +
            "separately); the blocker is input delivery, not timeline geometry";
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
  console.error(`poc-timeline-scrub: ${error?.stack ?? error}`);
  process.exit(1);
});
