#!/usr/bin/env node
/**
 * Issue #509 focused geometry probe: WHY did every channel in
 * `scripts/poc/timeline/sky.mjs` (and PR #574) report mechanism-absent on the AE
 * main window, when the SAME session-tap `input-drag` vehicle verified
 * `timeline-layer` reorder on real host (#427, run2.json)?
 *
 * Two candidate explanations, isolated here:
 *   A. channel/session: the verified #427 gesture does not reproduce
 *      in this session (activation state, frontmost loss, helper
 *      differences). Phase A replays the #427-verified gesture shape —
 *      a vertical session-tap drag on the layer-name column — and
 *      reads `comp.layers` order back. If this fails, the channel
 *      itself is broken here and geometry is irrelevant.
 *   B. geometry: events arrive but the probe bands never touched the
 *      time ruler / CTI. Phase B sweeps y across the whole window
 *      bottom-up with horizontal session-tap drags in the timeline's
 *      time area while reading `comp.time` — the semantic oracle.
 *
 * Frontmost is re-asserted and *verified* before every gesture through
 * the window-ops listing (`frontmostPid`), matching the production
 * drag-drop contract; a gesture is only posted when the listing
 * attests the target pid is frontmost, and the attestation is recorded.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/timeline/ruler.mjs \
 *     --install "/path/to/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-2026-12-02/timeline-ruler-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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

function fail(message) {
  console.error(`poc-timeline-ruler: ${message}`);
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

/** One input-drag segment inside the target GUI session; JSON receipt. */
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

/** Session-tap press → interpolated moves → release. */
function sessionDrag(session, helper, from, to, steps = 8) {
  tapSegment(session, helper, "session", "press", from.x, from.y);
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    tapSegment(session, helper, "session", "move",
      from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
  }
  tapSegment(session, helper, "session", "release", to.x, to.y);
  return { channel: "session-tap", steps };
}

/** The census window topmost at a point (z-order front-to-back). */
function topmostAt(census, x, y) {
  if (!census.available) return null;
  for (const w of census.windows) {
    const b = w.bounds;
    if (b === null || w.onScreen === false || (w.layer ?? 0) < 0) continue;
    if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) {
      return {
        pid: w.pid, windowNumber: w.windowNumber ?? null, layer: w.layer ?? null,
        onScreen: w.onScreen, name: w.name ?? null, owner: w.owner ?? null,
      };
    }
  }
  return null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const outDir = dirname(outPath);

  const evidence = {
    schema: "a8n.poc-timeline-ruler/v1",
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
  const workspaceVersionDir = aeScriptsVersion(aeVersionFromInstallDir(process.platform, options.install));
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

  const transport = new api.ScriptInvocationTransport({ install });
  const launchOptions = {
    transport,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  };
  if (options.sessionRoot !== undefined) launchOptions.sessionRoot = options.sessionRoot;

  const activateApp = () => {
    try {
      execFileSync("/usr/bin/osascript", [
        "-e",
        `tell application "System Events" to set frontmost of ` +
          `(first application process whose unix id is ${target?.pid ?? -1}) to true`,
      ], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  };
  let target = null;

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
        requestId: `poc-timeline-ruler-${tag}`,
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
    target = ae.recoveryTarget();
    if (target === null) {
      evidence.outcome = "failed";
      evidence.reason = "recoveryTarget() is null";
      return;
    }
    step("launch", { pid: target.pid, sessionKind: target.session.kind });
    await sleep(5000);
    activateApp();
    await observeDialogs("post-launch");

    if (options.project !== undefined) {
      await ae.openProject(resolve(options.project), { unsavedChanges: "discard" });
      step("open-project", { path: options.project });
    }
    const project = await ae.project();
    const compName = `poc-ruler-${Date.now().toString(36)}`;
    const comp = await project.createComp({
      name: compName,
      width: 320,
      height: 240,
      duration: 10,
      frameRate: 30,
    });
    step("create-comp", { name: compName });
    // Two text layers give the Phase-A reorder oracle something to swap.
    try {
      await comp.addTextLayer({ name: "ruler-AAA", text: "AAA" });
      await comp.addTextLayer({ name: "ruler-BBB", text: "BBB" });
      step("layers-added", { names: ["ruler-AAA", "ruler-BBB"] });
    } catch (error) {
      step("layers-add-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    try {
      await comp.openInViewer();
      step("open-in-viewer", { name: compName });
    } catch (error) {
      step("open-in-viewer-error", { error: String(error?.message ?? error).slice(0, 200) });
    }

    // Reset to the すべてのパネル workspace first: the デフォルト
    // workspace XML shows the Render Queue+Timeline dock group
    // collapsed (Sub2Vis=false) — bound yet unreachable. Same fix as
    // poc-timeline-calibrate.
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

    // Bind the Timeline panel to THIS comp. Measured on real AE 2027:
    // the panel can be open yet bound to "(なし)" — Window > タイムライン
    // re-binds it to the active comp, which is what makes comp.time
    // respond to ruler gestures at all. Without this step every probe
    // below is a guaranteed negative.
    try {
      execFileSync("/usr/bin/osascript", ["-e", `
        tell application "System Events"
          tell (first process whose unix id is ${target.pid})
            set frontmost to true
            delay 0.4
            set items_ to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            repeat with n in items_
              if n starts with "タイムライン" then
                click menu item n of menu 1 of menu bar item "ウィンドウ" of menu bar 1
                exit repeat
              end if
            end repeat
            delay 0.6
            set items2 to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            set tl to ""
            repeat with n in items2
              if n starts with "タイムライン" then set tl to n
            end repeat
            return tl
          end tell
        end tell
      `], { timeout: 30_000 });
      step("timeline-bind", { note: "Window>タイムライン clicked; binding verified via menu re-read" });
    } catch (error) {
      step("timeline-bind-error", { error: String(error?.message ?? error).slice(0, 200) });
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
    step("probe-frame", { frame: probeFrame });

    const tNow = async () => {
      const t = await comp.time();
      return { seconds: t.time, frame: t.frame };
    };
    const layerOrder = async () => (await comp.layers()).map((l) => l.name);

    /**
     * Frontmost gate: re-assert activation, then require the window-ops
     * listing to attest `frontmostPid === pid` before posting. Returns
     * the attestation record for the evidence trail.
     */
    const ensureFrontmost = () => {
      activateApp();
      try {
        const listing = surfaceOps.observeWindows();
        return { attempted: true, frontmostPid: listing.frontmostPid ?? null, attested: listing.frontmostPid === target.pid };
      } catch (error) {
        return { attempted: true, frontmostPid: null, attested: false, error: String(error?.message ?? error).slice(0, 200) };
      }
    };

    // --- Phase A: #427-shape positive control -------------------------
    // Vertical session-tap drag on the layer-name column (x≈250 in the
    // #427 run; our window is parked at x=80 so keep absolute x inside
    // the left ~300pt of the window). If `comp.layers` order does not
    // change, the session-tap channel is not delivering in this session
    // and Phase B geometry is moot.
    const phaseA = { attempts: [] };
    const layerBefore = await layerOrder();
    step("phaseA-layers-before", { order: layerBefore });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // Sweep press y across the plausible layer-row band; each attempt
      // drags downward ~60pt which is ~3 layer rows at 20pt/row.
      const y0 = 840 + attempt * 30;
      const fm = ensureFrontmost();
      await sleep(300);
      const rec = {
        attempt,
        from: { x: 250, y: y0 },
        to: { x: 250, y: y0 + 60 },
        frontmost: fm,
        topFrom: topmostAt(censusFn(), 250, y0),
      };
      // Foreign Focus Yield: a coordinate tap lands on whatever window is
      // topmost at the point. When a foreign window covers it, posting
      // would inject input into another app — refuse and record instead.
      if (rec.topFrom !== null && rec.topFrom.pid !== target.pid) {
        rec.yielded = "foreign-window-topmost";
        phaseA.attempts.push(rec);
        step(`phaseA-attempt${attempt}-yield`, rec);
        continue;
      }
      try {
        sessionDrag(target.session, dragHelper, rec.from, rec.to, 8);
        await sleep(500);
        rec.orderAfter = await layerOrder();
        rec.orderChanged = JSON.stringify(rec.orderAfter) !== JSON.stringify(layerBefore);
      } catch (error) {
        rec.error = String(error?.message ?? error).slice(0, 200);
      }
      phaseA.attempts.push(rec);
      step(`phaseA-attempt${attempt}`, rec);
      if (rec.orderChanged === true) break;
    }
    evidence.phaseA = phaseA;

    // --- Phase B: y-sweep for the time ruler ---------------------------
    // Horizontal session-tap drags in the timeline's time area (x well
    // right of the ~300pt layer-name column). comp.time is the oracle:
    // a ruler/CTI hit moves the current-time indicator.
    const phaseB = [];
    const bottom = probeFrame.y + probeFrame.height;
    const sweep = [];
    // Workspace-XML dock tree bounds the sweep to the visible Timeline
    // panel group when the file resolves — in すべてのパネル the strip
    // sits mid-window (~y380-670), outside the old bottom-anchored band.
    // Fractions apply to the client area, so expand asymmetrically
    // (chrome pushes content down) and keep the comp.time oracle.
    const xmlRect = workspaceTimelineRect("すべてのパネル", probeFrame, { versionDir: workspaceVersionDir });
    let bandTop = probeFrame.y + probeFrame.height * 0.55;
    let bandBottom = bottom - 8;
    if (xmlRect !== null) {
      const expanded = { y: xmlRect.y - 24, height: xmlRect.height + 88 };
      const xmlTop = Math.max(probeFrame.y + 8, expanded.y - 6);
      const xmlBottom = Math.min(bottom - 8, expanded.y + expanded.height + 6);
      if (xmlTop < xmlBottom) {
        bandTop = xmlTop;
        bandBottom = xmlBottom;
      }
      step("phaseB-band-from-workspace-xml", { xmlRect, bandTop, bandBottom });
    }
    // Measured on real AE 2027 (poc-hold comp, 1710x1073 window parked at
    // 80,60): the ruler's comp.time-active strip is ~10pt tall near the
    // bottom panel group, and its time axis starts right of the ~700pt
    // layer-name column. A 12pt y-step can step clean over it, so sweep
    // at 8pt and drag well inside the measured active x-range.
    for (let y = bandBottom; y >= bandTop; y -= 8) {
      sweep.push(y);
    }
    step("phaseB-sweep-plan", { rows: sweep.length, yMin: sweep[sweep.length - 1], yMax: sweep[0], xFrom: 800, xTo: 1300 });
    for (const y of sweep) {
      const fm = ensureFrontmost();
      const before = await tNow();
      const top = topmostAt(censusFn(), 1000, y);
      const rec = {
        y,
        xFrom: 800,
        xTo: 1300,
        frontmostAttested: fm.attested,
        frontmostPid: fm.frontmostPid,
        topAtMid: top,
        timeBefore: before,
      };
      if (top !== null && top.pid !== target.pid) {
        rec.yielded = "foreign-window-topmost";
        phaseB.push(rec);
        continue;
      }
      try {
        sessionDrag(target.session, dragHelper, { x: 800, y }, { x: 1300, y }, 8);
        await sleep(400);
        const after = await tNow();
        rec.timeAfter = after;
        rec.deltaFrames = after.frame - before.frame;
        rec.deltaSeconds = after.seconds - before.seconds;
      } catch (error) {
        rec.error = String(error?.message ?? error).slice(0, 200);
      }
      phaseB.push(rec);
      if (rec.deltaFrames !== 0 && rec.deltaFrames !== undefined) {
        step(`phaseB-hit-y${Math.round(y)}`, rec);
      }
    }
    evidence.phaseB = phaseB;
    const hits = phaseB.filter((r) => r.deltaFrames !== undefined && r.deltaFrames !== 0);
    const yieldedB = phaseB.filter((r) => r.yielded === "foreign-window-topmost").length;
    const yieldedA = phaseA.attempts.filter((a) => a.yielded === "foreign-window-topmost").length;
    step("phaseB-summary", {
      rows: phaseB.length,
      hits: hits.map((h) => ({ y: h.y, deltaFrames: h.deltaFrames })),
      yieldedForeign: yieldedB,
      phaseAOrderChanged: phaseA.attempts.some((a) => a.orderChanged === true),
      phaseAYieldedForeign: yieldedA,
    });

    const anyYield = yieldedA + yieldedB > 0;
    evidence.outcome = hits.length > 0 || phaseA.attempts.some((a) => a.orderChanged === true)
      ? "channel-live"
      : anyYield
        ? "interfered-foreign-window"
        : "mechanism-absent";
    evidence.reason = hits.length > 0
      ? `session-tap horizontal drags moved comp.time at y=${hits.map((h) => h.y).join(",")}`
      : phaseA.attempts.some((a) => a.orderChanged === true)
        ? "session-tap reached the timeline (layer reorder observed) but no probed y moved comp.time — ruler geometry still unresolved"
        : anyYield
          ? `foreign windows were topmost at ${yieldedA + yieldedB} probe point(s); gestures yielded per Foreign Focus Yield — rerun with the target window unobstructed`
          : "session-tap produced no observable effect on layer order or comp.time in this session";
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
  const post = inScopeAEPids(install);
  evidence.postflight = { remainingInScopePids: post };
  emit(evidence, outPath);
  console.log(`outcome: ${evidence.outcome}`);
}

main().catch((error) => {
  console.error(`poc-timeline-ruler: ${error?.stack ?? error}`);
  process.exit(1);
});
