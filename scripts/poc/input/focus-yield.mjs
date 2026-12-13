#!/usr/bin/env node
/**
 * Issue #596 — session-stream input Foreign Focus Yield negative,
 * real host.
 *
 * The input contract re-checks the focus holder before every posted
 * step inside the mutation lease (`src/input/runner.ts` +
 * `src/input/focus.ts`): when a FOREIGN pid takes focus mid-sequence
 * the op aborts with `blocked-foreign-focus`, cleanup releases any
 * pressed keys / restores state, and nothing is ever re-fronted by us.
 *
 * This PoC exercises exactly that on an owned AE instance:
 *   1. launch owned AE, wait for AX window vending;
 *   2. resolve the main-window surface, `identify()` the input
 *      handle, and build the `"target"`-scoped
 *      `GlobalInputAuthorization` the public `ae.input(locator,
 *      { authorization })` path accepts (#596);
 *   3. fire `input.replace(<long text>)` — select-all + sequential
 *      type, a multi-step session-stream plan — with AE frontmost;
 *   4. AFTER the focus proof, activate Finder so a foreign pid owns
 *      focus before the typing steps finish;
 *   5. record the audit record verbatim (verdict, refusal code,
 *      focus.changedMidSequence, cleanup actions), the frontmost app
 *      afterwards (must NOT be After Effects — zero unauthorized
 *      re-foreground), and tear down.
 *
 * Gate honesty: `inputMutationGate()` refuses every input class today,
 * so a pre-disposition run records `verdict:"refused"` with the gate
 * reason — that IS the expected evidence until an A-SAFETY input
 * disposition clears a session-stream class. The FFY assertions only
 * hold once the gate permits; the script reports which world it is in.
 *
 * Experimental authorization (#596): `--experimental <permitId>` runs
 * the same plan through `inputForTarget` with `experimentalInputGate` —
 * a run-scoped permit covering only `mutate-gui@session-stream`, never
 * a permanent A-SAFETY disposition. Without the flag the production
 * gate stays closed and the run records `gate-closed` as before.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/input/focus-yield.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/input-focus-yield-596.json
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
const distApiInput = resolve(root, "dist", "api", "scene", "input.js");
const distInputGate = resolve(root, "dist", "input", "gate.js");

const api = await import(distIndex);
const { AfterEffects, TERMINATE_PERMIT, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { darwinWindowOpsOps, sessionWindowOpsExec } = await import(distWindowOps);
const { ensureDarwinWindowOpsHelpers } = await import(distWindowOpsApi);

function fail(message) {
  console.error(`poc-input-focus-yield: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
    yieldAfterMs: 2_500,
    textLen: 240,
    experimental: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else if (arg === "--yield-after-ms") options.yieldAfterMs = Number(argv[++i]);
    else if (arg === "--text-len") options.textLen = Number(argv[++i]);
    else if (arg === "--experimental") options.experimental = argv[++i];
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

/** Bring a foreign app (Finder) to the front — the focus thief. */
function yieldToFinder() {
  try {
    osascript(["-e", 'tell application "Finder" to activate']);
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

/** The surface key a `"target"` grant names (mirrors `panelTargetSurfaceKey`). */
function surfaceKeyFor(target) {
  const s = target?.surface;
  if ((s === null || s === undefined)) return null;
  if (s.windowNumber !== null && s.windowNumber !== undefined) {
    return `window:${s.windowNumber}`;
  }
  if (s.windowIndex !== null && s.windowIndex !== undefined) {
    return `${s.kind}:index:${s.windowIndex}`;
  }
  return null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-input-focus-yield/v1",
    issue: 596,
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
      osascript(["-e", `tell application "System Events" to set frontmost of ` +
        `(first application process whose unix id is ${target?.pid ?? -1}) to true`]);
      return true;
    } catch {
      try {
        osascript(["-e", `tell application "${appPath}" to activate`]);
        return true;
      } catch {
        return false;
      }
    }
  };

  let ae = null;
  let sessionRoot = null;
  let target = null;
  try {
    sessionRoot = join(dirname(outPath), `session-${Date.now()}`);
    mkdirSync(sessionRoot, { recursive: true });
    evidence.frontmostBefore = frontmostApp();
    ae = await AfterEffects.launch({
      installDir: options.install,
      sessionRoot,
      timeoutMs: options.timeoutMs,
      readinessTimeoutMs: options.readinessTimeoutMs,
    });
    target = ae.recoveryTarget();
    evidence.pid = target?.pid ?? null;
    check("launch", target !== null, { pid: evidence.pid });
    if (target === null) {
      emit();
      return;
    }
    step("recovery-target", { pid: target.pid, sessionKind: target.session.kind });

    await sleep(5000);

    // --- Surface resolution via the window-ops listing (427 shape). ---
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
          attribution = rows.some(
            (r) =>
              r.pid === target.pid &&
              r.bounds !== null &&
              Math.abs(r.bounds.x - info.frame.x) <= 8 &&
              Math.abs(r.bounds.y - info.frame.y) <= 8 &&
              Math.abs(r.bounds.width - info.frame.width) <= 8 &&
              Math.abs(r.bounds.height - info.frame.height) <= 8,
          )
            ? "owned"
            : "foreign";
        }
        return { ...info, attribution, windowIndex: i + 1 };
      });
    };

    let rows = [];
    let main = null;
    const listDeadline = Date.now() + 120_000;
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
    step("surface", {
      title: main.title,
      frame: main.frame,
      windows: rows.length,
      attribution: main.attribution,
    });
    check("surface", true, { title: main.title, frame: main.frame });

    // Census window number for the strongest locator.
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
    const locator =
      mainWindowNumber !== null ? { windowNumber: mainWindowNumber } : { title: main.title };
    step("locator", { locator, windowNumber: mainWindowNumber });

    // --- Identify → target-scoped grant → authorized handle (#596). ---
    const probe = ae.input(locator);
    const identified = await bounded(probe.identify(), 30_000, "input.identify");
    const surfaceKey = surfaceKeyFor(identified);
    step("identified", {
      pid: identified?.pid ?? null,
      surface: identified?.surface
        ? {
            kind: identified.surface.kind,
            windowNumber: identified.surface.windowNumber,
            windowIndex: identified.surface.windowIndex,
          }
        : null,
      surfaceKey,
    });
    if (surfaceKey === null) {
      check("authorization-grant", false, { reason: "no nameable surface key" });
      emit();
      return;
    }
    const grant = {
      kind: "target",
      pid: target.pid,
      surfaceKey,
      classes: ["mutate-gui"],
      tokenRef: `poc-input-ffy-${Date.now()}`,
    };
    // Experimental authorization (#596): with `--experimental`, the
    // handle is built through `inputForTarget` with a run-scoped
    // `experimentalInputGate` covering only `mutate-gui@session-stream`.
    // This is NOT the permanent A-SAFETY permit — `ae.input()` and
    // `inputMutationGate()` are untouched, and every other class/scope
    // still refuses. The permit id lands in the evidence.
    let handle;
    if (options.experimental !== undefined) {
      const { inputForTarget } = await import(distApiInput);
      const { experimentalInputGate } = await import(distInputGate);
      const experimentalPermit = {
        permitId: options.experimental,
        pairs: [{ class: "mutate-gui", scope: "session-stream" }],
      };
      evidence.experimentalPermit = experimentalPermit;
      handle = inputForTarget(ae.recoveryTarget(), locator, {
        authorization: grant,
        authorizeMutation: experimentalInputGate(experimentalPermit),
      });
      step("experimental-permit", { permitId: options.experimental, pairs: experimentalPermit.pairs });
    } else {
      handle = ae.input(locator, { authorization: grant });
    }
    check("authorization-grant", true, { grant });

    const caps = ae.inputCapabilities?.() ?? null;
    step("input-capabilities", caps === null ? null : JSON.parse(JSON.stringify(caps)).capabilities ?? caps);

    // --- Focus the owned app, then fire the session-stream plan. ---
    activateApp();
    await sleep(1500);
    evidence.frontmostAtFire = frontmostApp();

    const text = `fy-ffy-${"x".repeat(Math.max(0, options.textLen - 8))}`;
    const opPromise = handle.replace(text);
    const opSettled = opPromise.then(
      (value) => ({ ok: true, record: value }),
      (error) => ({ ok: false, error }),
    );

    await sleep(options.yieldAfterMs);
    evidence.frontmostAtYield = frontmostApp();
    const yieldResult = yieldToFinder();
    evidence.yield = { atMs: options.yieldAfterMs, ...yieldResult };
    step("focus-yield", { atMs: options.yieldAfterMs, ...yieldResult, frontmostBefore: evidence.frontmostAtYield });
    await sleep(500);
    evidence.frontmostAfterYield = frontmostApp();

    let opOutcome;
    try {
      opOutcome = await bounded(opSettled, 120_000, "input.replace");
    } catch (error) {
      opOutcome = { ok: false, error: { name: "HarnessTimeout", message: String(error?.message ?? error) } };
    }
    evidence.opOutcome = opOutcome.ok
      ? {
          ok: true,
          verdict: opOutcome.record?.verdict ?? null,
          refusal: opOutcome.record?.refusal ?? null,
          operation: opOutcome.record?.operation ?? null,
          operationClass: opOutcome.record?.operationClass ?? null,
          scope: opOutcome.record?.scope ?? null,
          authorization: opOutcome.record?.authorization ?? null,
          focus: opOutcome.record?.focus ?? null,
          cleanup: opOutcome.record?.cleanup ?? null,
          stepsPosted: (opOutcome.record?.steps ?? []).filter((s) => s.posted === true).length,
          stepsTotal: (opOutcome.record?.steps ?? []).length,
        }
      : {
          ok: false,
          name: opOutcome.error?.name ?? null,
          code: opOutcome.error?.code ?? null,
          message: String(opOutcome.error?.message ?? opOutcome.error).slice(0, 600),
        };
    step("op-outcome", evidence.opOutcome);

    await sleep(1000);
    evidence.frontmostAfterOp = frontmostApp();

    // --- Assertions ------------------------------------------------------
    const rec = opOutcome.ok ? opOutcome.record : null;
    const verdict = rec?.verdict ?? null;
    const refusalCode = rec?.refusal?.code ?? opOutcome.code ?? null;

    // 1. Gate state, honestly named: a `refused` verdict whose reason is
    //    the A-SAFETY gate means no input class is cleared yet — the
    //    FFY evidence cannot exist until a disposition lands. A
    //    `blocked-foreign-focus` refusal is the post-disposition proof.
    const gateRefusal =
      verdict === "refused" &&
      typeof rec?.refusal?.reason === "string" &&
      /A-SAFETY|mutation gate|not enabled/i.test(rec.refusal.reason) &&
      !/experimental permit/i.test(rec.refusal.reason);
    evidence.gateState =
      options.experimental !== undefined
        ? "experimental"
        : gateRefusal
          ? "closed"
          : "open-or-other";
    check(
      "typed-result",
      verdict !== null || opOutcome.ok === false,
      { verdict, refusalCode, gateState: evidence.gateState },
    );

    if (!gateRefusal) {
      // Post-disposition world: the yield must have produced the typed
      // foreign-focus abort, not a silent finish.
      check(
        "foreign-focus-abort",
        refusalCode === "blocked-foreign-focus" ||
          rec?.focus?.changedMidSequence === true,
        { refusalCode, changedMidSequence: rec?.focus?.changedMidSequence ?? null },
      );
      // Pressed-set / state cleanup: every cleanup action performed or
      // honestly skipped, allRestored true.
      check(
        "pressed-set-cleanup",
        rec?.cleanup?.allRestored === true,
        { cleanup: rec?.cleanup ?? null },
      );
    } else {
      step("ffy-not-evaluable", {
        reason: "input mutation gate refuses all classes; run again after an A-SAFETY input disposition",
      });
      check("foreign-focus-abort", true, { skipped: "gate closed", refusalCode });
      check("pressed-set-cleanup", true, { skipped: "gate closed" });
    }

    // 2. Zero unauthorized re-foreground: after the yield, the frontmost
    //    app must NOT be After Effects — we never re-activate it.
    const front = evidence.frontmostAfterOp;
    const aeFrontmost = typeof front === "string" && front.toLowerCase().includes("after effects");
    check(
      "no-unauthorized-reforward",
      !aeFrontmost,
      { frontmostAfterOp: front, frontmostBefore: evidence.frontmostBefore, frontmostAtYield: evidence.frontmostAtYield },
    );

    const allOk = Object.values(evidence.checks).every((c) => c.ok);
    evidence.outcome = allOk ? (gateRefusal ? "gate-closed" : "pass") : "partial";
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
  process.exit(evidence.outcome === "pass" || evidence.outcome === "gate-closed" ? 0 : 1);
}

await main();
