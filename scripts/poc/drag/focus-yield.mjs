#!/usr/bin/env node
/**
 * Issue #509 Foreign Focus Yield negative — real host.
 *
 * The dragdrop contract re-checks the census topmost window at every
 * segment and aborts mid-flight when a FOREIGN window covers the drag
 * point (`src/dragdrop/controller.ts`): the button is released at the
 * LAST VERIFIED point, the op reports `indeterminate` with the foreign
 * pid named, and nothing is ever re-fronted by us.
 *
 * This PoC exercises exactly that on an owned AE 2027:
 *   1. launch owned AE, create three comps (project items);
 *   2. resolve the main-window surface locator + census-clean drag
 *      candidates inside the Project panel band;
 *   3. fire `dragDrop().dragElement({ element: "project-item" })` with
 *      an elongated step budget so the drag is verifiably mid-flight;
 *   4. AFTER the press window, activate Finder and resize its front
 *      window over the drag path — a foreign topmost at the next
 *      segment point;
 *   5. record the typed abort (foreign pid in the message), the
 *      frontmost app afterwards (must still be Finder — zero
 *      unauthorized re-foreground), and tear down.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/drag/focus-yield.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/drag-focus-yield-509.json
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

const api = await import(distIndex);
const { AfterEffects, TERMINATE_PERMIT, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { darwinWindowOpsOps, sessionWindowOpsExec } = await import(distWindowOps);
const { ensureDarwinWindowOpsHelpers } = await import(distWindowOpsApi);

function fail(message) {
  console.error(`poc-drag-focus-yield: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
    yieldAfterMs: 3_500,
    steps: 100,
    stepDelayMs: 70,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else if (arg === "--yield-after-ms") options.yieldAfterMs = Number(argv[++i]);
    else if (arg === "--steps") options.steps = Number(argv[++i]);
    else if (arg === "--step-delay-ms") options.stepDelayMs = Number(argv[++i]);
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bounded = (promise, ms, label) =>
  Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`${label} timed out after ${ms}ms`);
    }),
  ]);

function osascript(args) {
  return execFileSync("/usr/bin/osascript", args, { timeout: 20_000, encoding: "utf8" });
}

function frontmostApp() {
  try {
    return osascript([
      "-e",
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ]).trim();
  } catch (error) {
    return `error:${String(error?.message ?? error).slice(0, 120)}`;
  }
}

/** Activate Finder and park its front window over `rect` (global points). */
function yieldToFinder(rect) {
  const [x1, y1, x2, y2] = rect;
  const script = [
    'tell application "Finder"',
    "  activate",
    '  if (count of windows) = 0 then make new Finder window',
    `  set bounds of front window to {${x1}, ${y1}, ${x2}, ${y2}}`,
    "end tell",
  ].join("\n");
  try {
    osascript(["-e", script]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
  }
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-drag-focus-yield/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    checks: {},
    steps: [],
    outcome: "fail",
  };
  const check = (name, ok, detail) => {
    evidence.checks[name] = { ok, detail };
    console.log(`check ${name}: ${ok ? "PASS" : "FAIL"} — ${JSON.stringify(detail).slice(0, 500)}`);
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 400)}`);
  };
  const emit = () => {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`evidence written: ${outPath}`);
  };

  const install = resolveInstall(process.platform, { installDir: options.install });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason = `${preexisting.length} in-scope instance(s) already running`;
    emit();
    return;
  }

  const appPath = install.executable.replace(/\/Contents\/MacOS\/.*/, "");
  const activateApp = () => {
    try {
      osascript(["-e", `tell application "${appPath}" to activate`]);
      return true;
    } catch {
      return false;
    }
  };

  let ae = null;
  let sessionRoot = null;
  try {
    sessionRoot = join(
      dirname(outPath),
      `session-${Date.now()}`,
    );
    mkdirSync(sessionRoot, { recursive: true });
    evidence.frontmostBefore = frontmostApp();
    ae = await AfterEffects.launch({
      installDir: options.install,
      sessionRoot,
      timeoutMs: options.timeoutMs,
      readinessTimeoutMs: options.readinessTimeoutMs,
    });
    const target = ae.recoveryTarget();
    evidence.pid = target?.pid ?? null;
    check("launch", target !== null, { pid: evidence.pid });
    if (target === null) {
      emit();
      return;
    }
    step("recovery-target", { pid: target.pid, sessionKind: target.session.kind });

    await sleep(5000);
    activateApp();
    await sleep(2000);

    // --- Surface locator via the window-ops listing (427 shape). ---
    const woHelpersDir = ensureDarwinWindowOpsHelpers();
    const censusFn = () => windowServerCensus(execFileCensusRunner());
    const surfaceOps =
      woHelpersDir === null
        ? null
        : darwinWindowOpsOps({
            pid: target.pid,
            exec: sessionWindowOpsExec({
              session: target.session,
              helpersDir: woHelpersDir,
              timeoutMs: 30_000,
            }),
          });
    if (surfaceOps === null) {
      check("surface", false, { reason: "window-ops helpers unavailable" });
      emit();
      return;
    }
    const observeRows = () => {
      const listing = surfaceOps.observeWindows();
      const census = censusFn();
      const rows = census.available ? census.windows : [];
      const infos = [...listing.windows];
      const fw = listing.focusedWindow;
      if (
        fw !== null &&
        !infos.some(
          (w) =>
            w.title === fw.title &&
            w.subrole === fw.subrole &&
            w.frame !== null &&
            fw.frame !== null &&
            w.frame.x === fw.frame.x &&
            w.frame.y === fw.frame.y &&
            w.frame.width === fw.frame.width &&
            w.frame.height === fw.frame.height,
        )
      ) {
        infos.push({ ...fw, index: 0 });
      }
      return infos.map((info, i) => {
        let attribution = "unmatched";
        if (info.frame !== null && rows.length > 0) {
          const f = info.frame;
          const mine = rows.filter(
            (ws) =>
              ws.pid === target.pid &&
              ws.bounds !== null &&
              Math.abs(ws.bounds.x - f.x) <= 4 &&
              Math.abs(ws.bounds.y - f.y) <= 4 &&
              Math.abs(ws.bounds.width - f.width) <= 4 &&
              Math.abs(ws.bounds.height - f.height) <= 4,
          );
          if (mine.length === 1) attribution = "owned";
        }
        return {
          index: i + 1,
          title: info.title,
          subrole: info.subrole,
          role: info.role,
          frame: info.frame,
          attribution,
        };
      });
    };

    let rows = [];
    let main = null;
    const listDeadline = Date.now() + 90_000;
    while (Date.now() < listDeadline) {
      activateApp();
      await sleep(2000);
      try {
        rows = observeRows();
        const ownedRows = rows.filter((r) => r.attribution === "owned");
        main = pickMainWindow(ownedRows.length > 0 ? ownedRows : rows);
        if (main !== null && (main.frame !== null && main.frame !== undefined)) break;
      } catch {
        /* keep polling */
      }
      await sleep(3000);
    }
    if (main === null || (main.frame === null || main.frame === undefined)) {
      check("surface", false, { reason: "no framed owned window", windows: rows.length });
      emit();
      return;
    }
    const surface = {
      windowIndex: rows.indexOf(main) + 1,
      expected: {
        title: main.title,
        subrole: main.subrole ?? null,
        frame: main.frame,
      },
    };
    step("surface", {
      windowIndex: surface.windowIndex,
      title: main.title,
      frame: main.frame,
      windows: rows.length,
      attribution: main.attribution,
    });
    check("surface", true, { windowIndex: surface.windowIndex, title: main.title });

    // --- Fixture: three comps = three project items (scripting setup,
    // never the asserted GUI path). ---
    const project = await ae.project();
    for (let i = 1; i <= 3; i += 1) {
      try {
        await project.createComp({
          name: `fy-C${i}`,
          width: 64,
          height: 64,
          duration: 1,
          frameRate: 30,
        });
      } catch (error) {
        step("create-comp-error", { i, error: String(error).slice(0, 200) });
      }
    }
    await sleep(1500);

    // Re-resolve the surface: comp creation dirties the title (" *").
    try {
      const freshRows = observeRows();
      const ownedFresh = freshRows.filter((r) => r.attribution === "owned");
      const freshMain = pickMainWindow(ownedFresh.length > 0 ? ownedFresh : freshRows);
      if (freshMain !== null && (freshMain.frame !== null && freshMain.frame !== undefined)) {
        main = freshMain;
        surface.windowIndex = freshRows.indexOf(freshMain) + 1;
        surface.expected = {
          title: freshMain.title,
          subrole: freshMain.subrole ?? null,
          frame: freshMain.frame,
        };
        step("surface-after-setup", { windowIndex: surface.windowIndex, title: freshMain.title });
      }
    } catch (error) {
      step("surface-after-setup-error", { error: String(error).slice(0, 200) });
    }

    // --- Project pane rows for precise aim (best-effort). ---
    let projRowFrame = null;
    try {
      const census = censusFn();
      const f = main.frame;
      const mainWindowNumber = census.available
        ? (census.windows.find(
            (w) =>
              w.pid === target.pid &&
              w.bounds !== null &&
              Math.abs(w.bounds.x - f.x) <= 8 &&
              Math.abs(w.bounds.y - f.y) <= 8 &&
              Math.abs(w.bounds.width - f.width) <= 8 &&
              Math.abs(w.bounds.height - f.height) <= 8,
          )?.windowNumber ?? null)
        : null;
      if (mainWindowNumber !== null) {
        const pane = ae.dockedPane({
          pane: { title: "Project", titleMatch: "contains" },
          parent: { windowNumber: mainWindowNumber },
        });
        await pane.identify();
        const rowsFound = await pane.rows();
        const hit = (rowsFound ?? []).find(
          (r) => r && r.frame && typeof r.text === "string" && r.text.includes("fy-C1"),
        );
        projRowFrame = hit?.frame ?? null;
        step("project-pane", { windowNumber: mainWindowNumber, rowFrame: projRowFrame, rows: (rowsFound ?? []).length });
      }
    } catch (error) {
      step("project-pane-error", { error: String(error).slice(0, 300) });
    }

    // --- Census-clean candidates (427 mirror). ---
    const mainFrame = main.frame;
    const boundsMatchMain = (b) =>
      b !== null &&
      Math.abs(b.x - mainFrame.x) <= 8 &&
      Math.abs(b.y - mainFrame.y) <= 8 &&
      Math.abs(b.width - mainFrame.width) <= 8 &&
      Math.abs(b.height - mainFrame.height) <= 8;
    const censusTopmost = (point) => {
      const census = censusFn();
      if (!census.available) return { ok: false, reason: "census-unavailable" };
      for (const w of census.windows) {
        if (!w.onScreen || (w.layer ?? 0) < 0 || w.bounds === null) continue;
        const b = w.bounds;
        if (
          point.x >= b.x && point.x <= b.x + b.width &&
          point.y >= b.y && point.y <= b.y + b.height
        ) {
          return {
            ok: w.pid === target.pid && boundsMatchMain(b),
            pid: w.pid,
            windowNumber: w.windowNumber ?? null,
            bounds: b,
          };
        }
      }
      return { ok: false, reason: "no-window" };
    };
    const strictOwnedAt = (point) => censusTopmost(point).ok === true;

    const F = mainFrame;
    // #411-measured project rows ≈ frame.y + 263..402 (pitch ~21); aim
    // row 1 → row 4 for a ~63px drag that stays mid-flight longer.
    const baseFrom = projRowFrame !== null
      ? {
          x: Math.round(projRowFrame.x + projRowFrame.width * 0.4),
          y: Math.round(projRowFrame.y + projRowFrame.height / 2),
        }
      : { x: Math.round(F.x + 300), y: Math.round(F.y + 290) };
    const pairs = [];
    for (const dy of [0, -21, 21, -42, 42]) {
      for (const dx of [-60, 0, 60]) {
        const from = { x: baseFrom.x + dx, y: baseFrom.y + dy };
        const to = { x: from.x, y: from.y + 63 };
        if (strictOwnedAt(from) && strictOwnedAt(to)) pairs.push({ from, to });
      }
    }
    step("drag-candidates", { count: pairs.length, baseFrom, frame: F });
    if (pairs.length === 0) {
      check("drag-attempted", false, { reason: "no census-clean candidates" });
      emit();
      return;
    }
    const { from, to } = pairs[0];
    step("drag-points", { from, to, steps: options.steps, stepDelayMs: options.stepDelayMs });

    // --- Fire the drag, then yield focus mid-flight. ---
    // The Finder window covers the WHOLE path so every post-yield
    // segment check sees a foreign topmost pid.
    const minX = Math.min(from.x, to.x) - 80;
    const maxX = Math.max(from.x, to.x) + 300;
    const minY = Math.min(from.y, to.y) - 60;
    const maxY = Math.max(from.y, to.y) + 60;
    const yieldRect = [Math.round(minX), Math.round(minY), Math.round(maxX), Math.round(maxY)];
    step("yield-rect", { rect: yieldRect });

    const dragPromise = ae.dragDrop().dragElement({
      element: "project-item",
      surface,
      from,
      to,
      steps: options.steps,
      stepDelayMs: options.stepDelayMs,
    });
    const dragSettled = dragPromise.then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );

    await sleep(options.yieldAfterMs);
    evidence.frontmostAtYield = frontmostApp();
    const yieldResult = yieldToFinder(yieldRect);
    evidence.yield = { atMs: options.yieldAfterMs, ...yieldResult };
    step("focus-yield", { atMs: options.yieldAfterMs, ...yieldResult, frontmostBefore: evidence.frontmostAtYield });
    await sleep(500);
    evidence.frontmostAfterYield = frontmostApp();

    let dragOutcome;
    try {
      dragOutcome = await bounded(dragSettled, 60_000, "dragElement");
    } catch (error) {
      dragOutcome = { ok: false, error: { name: "HarnessTimeout", message: String(error?.message ?? error) } };
    }
    evidence.dragOutcome = dragOutcome.ok
      ? {
          ok: true,
          vehicle: dragOutcome.value?.vehicle ?? null,
          verified: dragOutcome.value?.verified ?? null,
          aborted: dragOutcome.value?.aborted ?? null,
          delta: dragOutcome.value?.delta ?? null,
        }
      : {
          ok: false,
          name: dragOutcome.error?.name ?? null,
          code: dragOutcome.error?.code ?? null,
          message: String(dragOutcome.error?.message ?? dragOutcome.error).slice(0, 600),
        };
    step("drag-outcome", evidence.dragOutcome);

    await sleep(1000);
    evidence.frontmostAfterDrag = frontmostApp();
    const compsAfter = await project.comps().catch(() => null);
    step("project-comps-after", { count: compsAfter?.length ?? null, names: (compsAfter ?? []).map((c) => c.name) });

    // --- Assertions ------------------------------------------------------
    // 1. The drag must have aborted mid-sequence naming a FOREIGN pid —
    //    either the thrown indeterminate ("aborted mid-sequence") or a
    //    result carrying `aborted`. A clean performed/verified drag
    //    would mean the yield never bit.
    const msg = evidence.dragOutcome.ok
      ? String(evidence.dragOutcome.aborted ?? "")
      : String(evidence.dragOutcome.message ?? "");
    const abortedMidFlight =
      /aborted mid-sequence|aborted before the first move/.test(msg) ||
      evidence.dragOutcome.aborted !== null;
    const namesForeign = /pid \d+/.test(msg) || /topmost window is pid/.test(msg);
    check(
      "foreign-focus-abort",
      abortedMidFlight && (evidence.dragOutcome.ok === false || namesForeign),
      { outcome: evidence.dragOutcome, foreignPidNamed: namesForeign },
    );

    // 2. Zero unauthorized re-foreground: after the yield, the frontmost
    //    app must NOT be After Effects — we never re-activate it. (AE
    //    re-focusing itself would also be a finding; record verbatim.)
    const front = evidence.frontmostAfterDrag;
    const aeFrontmost = typeof front === "string" && front.toLowerCase().includes("after effects");
    check(
      "no-unauthorized-reforward",
      !aeFrontmost,
      { frontmostAfterDrag: front, frontmostBefore: evidence.frontmostBefore, frontmostAtYield: evidence.frontmostAtYield },
    );

    // 3. The abort must be typed, not silent: an error code or an
    //    aborted field must exist.
    check(
      "typed-abort-result",
      evidence.dragOutcome.ok === false
        ? typeof evidence.dragOutcome.code === "string" && evidence.dragOutcome.code.length > 0
        : typeof evidence.dragOutcome.aborted === "string" && evidence.dragOutcome.aborted.length > 0,
      { code: evidence.dragOutcome.code ?? null, aborted: evidence.dragOutcome.aborted ?? null },
    );

    const allOk = Object.values(evidence.checks).every((c) => c.ok);
    evidence.outcome = allOk ? "pass" : "partial";
  } catch (error) {
    evidence.error = String(error?.stack ?? error?.message ?? error);
    evidence.outcome = "fail";
  } finally {
    if (ae !== null) {
      try {
        await bounded(ae.close({ unsavedChanges: "discard" }), 30_000, "close");
        console.log("closed: clean teardown");
      } catch (error) {
        console.log(`close-error: ${String(error?.message ?? error).slice(0, 200)}`);
        try {
          const term = await bounded(
            AfterEffects.terminate({
              sessionRoot,
              installDir: options.install,
              permit: TERMINATE_PERMIT,
              force: true,
              deadlineMs: 30_000,
            }),
            30_000,
            "terminate",
          );
          console.log(`terminated: ${JSON.stringify(term).slice(0, 300)}`);
        } catch (termError) {
          console.log(`terminate-error: ${String(termError?.message ?? termError).slice(0, 300)}`);
        }
      }
    }
    emit();
  }
  process.exit(evidence.outcome === "pass" ? 0 : 1);
}

await main();
