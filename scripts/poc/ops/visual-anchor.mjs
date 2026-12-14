#!/usr/bin/env node
/**
 * Issue #509 real-host probe: can a *visual anchor* resolve a known
 * control on After Effects' main window when the AX/UI-elements walk
 * cannot see it (#406-class)? This is the resolver pillar "visual
 * anchor" measured honestly BEFORE any product wiring: OCR word boxes
 * → line candidates → global display points via the census frame,
 * cross-checked against z-order topmost and the occlusion estimate.
 *
 * What it does, in order:
 *   1. refuses to run when the target install already has an in-scope
 *      AE (an owned launch would attach to it — never done here);
 *   2. launches owned AE, opens a project, creates a known comp and
 *      opens it in the viewer (scripting setup only — never the
 *      asserted path);
 *   3. parks the main window at a known frame via the #563-cleared
 *      `windowOps.move` class and resolves its CGWindowID;
 *   4. captures the owned window (`screencapture -l`) and runs
 *      tesseract TSV (jpn+eng, word boxes) on it;
 *   5. builds line-granularity candidates in GLOBAL display points via
 *      the same `pixelButtonCandidates` mapping the dialog-perception
 *      path uses, then answers a fixed query set:
 *        - the generated comp name (expect ≥1 — the project panel and
 *          the viewer tab may BOTH match, which is the ambiguity case
 *          the resolver must report, not collapse);
 *        - the Timeline dock label (ja/en);
 *        - a guaranteed-absent control string (must report absent);
 *   6. for every matched candidate records: global rect, whether it
 *      lands inside the census frame, which census row is topmost at
 *      its center, and the window-level occlusion estimate;
 *   7. closes the owned instance, runs a postflight census, and only
 *      then emits the evidence file.
 *
 * Honest scope: an OCR-text anchor is ONE leg of the composite
 * resolution basis (pid + window identity + anchor + geometry + occlusion
 * + focus). This PoC measures whether that leg produces unique,
 * correctly-mapped candidates on real AE — it does NOT claim a click
 * vehicle, and it never posts input.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/ops/visual-anchor.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/visual-anchor-509.json
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
const distOcr = resolve(root, "dist", "platform", "darwin", "observe", "ocr.js");
const distPerception = resolve(root, "dist", "platform", "darwin", "observe", "dialog-perception.js");
const distCensus = resolve(root, "dist", "platform", "darwin", "observe", "window-census.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { darwinWindowOpsOps, sessionWindowOpsExec } = await import(distWindowOps);
const { ensureDarwinWindowOpsHelpers } = await import(distWindowOpsApi);
const { createTesseractOcr } = await import(distOcr);
const { pixelButtonCandidates } = await import(distPerception);
const { censusWindowOcclusion } = await import(distCensus);

function fail(message) {
  console.error(`poc-visual-anchor: ${message}`);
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
    ocrTimeoutMs: 180_000,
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
    else if (arg === "--ocr-timeout-ms") options.ocrTimeoutMs = Number(argv[++i]);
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

/** The census window topmost at a point (z-order front-to-back). */
function topmostAt(census, x, y) {
  if (!census.available) return null;
  for (const w of census.windows) {
    const b = w.bounds;
    if (b === null || w.onScreen === false || (w.layer ?? 0) < 0) continue;
    if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) {
      return { pid: w.pid, windowNumber: w.windowNumber ?? null, layer: w.layer ?? null, onScreen: w.onScreen };
    }
  }
  return null;
}

function insideRect(rect, outer) {
  return (
    rect.x >= outer.x - 0.5 &&
    rect.y >= outer.y - 0.5 &&
    rect.x + rect.width <= outer.x + outer.width + 0.5 &&
    rect.y + rect.height <= outer.y + outer.height + 0.5
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const outDir = dirname(outPath);

  const evidence = {
    schema: "a8n.poc-visual-anchor/v1",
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

  // Sanctioned dialog handling — identical posture to poc-timeline-scrub:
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
        requestId: `poc-visual-anchor-${tag}`,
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
    const compName = `poc-anchor-${Date.now().toString(36)}`;
    const comp = await project.createComp({
      name: compName,
      width: 320,
      height: 240,
      duration: 10,
      frameRate: 30,
    });
    step("create-comp", { name: compName });
    try {
      await comp.openInViewer();
      step("open-in-viewer", { name: compName });
    } catch (error) {
      step("open-in-viewer-error", { error: String(error?.message ?? error).slice(0, 200) });
    }

    // --- Window listing → main window → park + census row. ---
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

    // Park the owned main window — the #563-cleared windowOps class.
    // A single fixed spot is not enough: whatever foreign window sits
    // there (this PoC's own Terminal covered (80,60,1026×644) on the
    // first run) occludes the capture's *visibility*, though
    // `screencapture -l` still reads the window's backing store. The
    // resolver's occlusion leg must see a truthful census, so try a
    // small set of candidate frames and keep the first whose census
    // occlusion estimate is not "full".
    const PARK_CANDIDATES = [
      { x: 80, y: 60 },
      { x: 700, y: 60 },
      { x: 80, y: 480 },
      { x: 700, y: 480 },
      { x: 400, y: 300 },
    ];
    let probeFrame = main.frame;
    let parkOcclusion = null;
    for (const spot of PARK_CANDIDATES) {
      try {
        const wops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
        const moved = await wops.move(spot);
        const afterFrame = moved?.after?.window?.frame ?? null;
        step("window-park", { verdict: moved?.verdict ?? null, spot, frame: afterFrame });
        if (afterFrame === null) continue;
        probeFrame = afterFrame;
        // Census row at the new frame + occlusion estimate.
        const c = censusFn();
        const row = c.available
          ? c.windows.find((w) =>
              w.pid === target.pid && w.bounds !== null &&
              Math.abs(w.bounds.x - afterFrame.x) <= 8 &&
              Math.abs(w.bounds.y - afterFrame.y) <= 8 &&
              Math.abs(w.bounds.width - afterFrame.width) <= 8 &&
              Math.abs(w.bounds.height - afterFrame.height) <= 8)
          : null;
        const occ = row === null || row === undefined
          ? "unknown"
          : censusWindowOcclusion(
              c.available ? c.windows : [],
              row,
              undefined,
              c.available ? c.windows.findIndex((w) => w.windowNumber === row.windowNumber) : undefined,
            );
        step("window-park-occlusion", { spot, occlusion: occ });
        parkOcclusion = occ;
        if (occ !== "full") break;
      } catch (error) {
        step("window-park-error", { spot, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
    step("window-park-final", { frame: probeFrame, occlusion: parkOcclusion });

    // Census row + windowNumber for the owned window at probeFrame.
    const censusForNumber = censusFn();
    const f = probeFrame;
    const ownedRow = censusForNumber.available
      ? censusForNumber.windows.find((w) =>
          w.pid === target.pid && w.bounds !== null &&
          Math.abs(w.bounds.x - f.x) <= 8 && Math.abs(w.bounds.y - f.y) <= 8 &&
          Math.abs(w.bounds.width - f.width) <= 8 && Math.abs(w.bounds.height - f.height) <= 8)
      : null;
    const wn = ownedRow?.windowNumber ?? null;
    step("main-window-number", { windowNumber: wn, bounds: ownedRow?.bounds ?? null });
    if (wn === null || ownedRow === null || ownedRow.bounds === null) {
      evidence.outcome = "failed";
      evidence.reason = "owned census row with bounds not found";
      return;
    }

    // --- Window capture + OCR. ---
    const capturePath = join(outDir, "visual-anchor-window.png");
    try {
      execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l", String(wn), capturePath], { timeout: 30_000 });
      step("window-capture", { path: capturePath });
    } catch (error) {
      evidence.outcome = "failed";
      evidence.reason = `window capture failed: ${String(error?.message ?? error).slice(0, 200)}`;
      return;
    }

    const ocr = createTesseractOcr({ includeBoxes: true, timeoutMs: options.ocrTimeoutMs });
    const ocrResult = await ocr(capturePath);
    step("ocr", {
      ok: ocrResult.ok,
      reason: ocrResult.ok ? null : (ocrResult.reason ?? null),
      languages: ocrResult.languages,
      durationMs: ocrResult.durationMs,
      timedOut: ocrResult.timedOut,
      words: ocrResult.words?.length ?? null,
      image: ocrResult.image ?? null,
    });
    if (!ocrResult.ok || ocrResult.words === undefined || ocrResult.image === undefined) {
      evidence.outcome = "failed";
      evidence.reason = `OCR produced no usable result: ${ocrResult.reason ?? "no word boxes"}`;
      evidence.ocr = {
        ok: ocrResult.ok,
        reason: ocrResult.reason ?? null,
        languages: ocrResult.languages,
        durationMs: ocrResult.durationMs,
      };
      return;
    }

    const frame = ownedRow.bounds;
    const candidates = pixelButtonCandidates(ocrResult.words, ocrResult.image, {
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
    });
    const scaleX = frame.width / ocrResult.image.width;
    const scaleY = frame.height / ocrResult.image.height;
    step("line-candidates", {
      count: candidates.length,
      imageToFrameScale: { x: scaleX, y: scaleY },
      frame,
      note: "scale ≈ backing-store factor (2 on Retina); capture px → global points",
    });
    evidence.candidates = candidates.slice(0, 60).map((c) => ({
      label: c.label,
      bounds: c.bounds,
    }));

    // Window-level occlusion estimate for context (the owned row).
    const censusNow = censusFn();
    const occlusion = censusWindowOcclusion(
      censusNow.available ? censusNow.windows : [],
      ownedRow,
      undefined,
      censusNow.available ? censusNow.windows.findIndex((w) => w.windowNumber === wn) : undefined,
    );
    step("window-occlusion", { occlusion });

    // --- Anchor queries. ---
    const queries = [
      {
        id: "comp-name",
        expect: "at-least-one",
        match: (label) => label.toLowerCase().includes(compName.toLowerCase()),
      },
      {
        id: "timeline-label",
        expect: "record",
        match: (label) => /タイムライン|timeline/i.test(label),
      },
      {
        id: "composition-label",
        expect: "record",
        match: (label) => /コンポジション|composition/i.test(label),
      },
      {
        id: "absent-control",
        expect: "absent",
        match: (label) => label.toLowerCase().includes("zzz-no-such-anchor-qqq"),
      },
    ];

    evidence.anchors = [];
    for (const q of queries) {
      const hits = candidates.filter((c) => q.match(c.label));
      const verdict =
        hits.length === 0 ? "absent" : hits.length === 1 ? "unique" : "ambiguous";
      const censusCheck = censusFn();
      const anchor = {
        id: q.id,
        expect: q.expect,
        verdict,
        matchCount: hits.length,
        candidates: hits.slice(0, 12).map((c) => {
          const cx = c.bounds.x + c.bounds.width / 2;
          const cy = c.bounds.y + c.bounds.height / 2;
          const top = topmostAt(censusCheck, cx, cy);
          return {
            label: c.label,
            bounds: c.bounds,
            insideWindow: insideRect(c.bounds, frame),
            topmostAtCenter: top === null
              ? null
              : { pid: top.pid, windowNumber: top.windowNumber, isOwned: top.pid === target.pid },
          };
        }),
      };
      evidence.anchors.push(anchor);
      step(`anchor-${q.id}`, { verdict, matchCount: hits.length });
    }

    // Verdict: every query answered honestly, the absent control stayed
    // absent, and at least one positive anchor produced mapped geometry.
    const absentOk = evidence.anchors.find((a) => a.id === "absent-control")?.verdict === "absent";
    const positives = evidence.anchors.filter((a) => a.id !== "absent-control");
    const anyMapped = positives.some((a) =>
      a.candidates.some((c) => c.insideWindow && c.topmostAtCenter?.isOwned === true));
    evidence.outcome = absentOk && anyMapped ? "anchors-resolve" : "anchors-unresolved";
    evidence.reason =
      `OCR line candidates mapped to global points; absent control verdict ` +
      `${absentOk ? "correct" : "WRONG"}; positive anchors with in-window ` +
      `owned-topmost geometry: ${anyMapped ? "yes" : "no"}. ` +
      "OCR text is one leg of the composite basis — uniqueness, geometry " +
      "and occlusion are recorded per candidate; no click vehicle is claimed.";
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

  const post = inScopeAEPids(install);
  evidence.postflight = { remainingInScopePids: post };
  emit(evidence, outPath);
  console.log(`outcome: ${evidence.outcome}`);
}

main().catch((error) => {
  console.error(`poc-visual-anchor: ${error?.stack ?? error}`);
  process.exit(1);
});
