#!/usr/bin/env node
/**
 * Issue #509 real-host e2e: the PRODUCTION `ae.menuBar().invoke` path
 * through `menuInvokeGate()` — allowed scope dispatches, refused scope
 * refuses, on owned AE 2027.
 *
 *   allowed:  ウィンドウ > オーディオ (panel-visibility toggle — bounded,
 *             reversible, and its effect is census-visible as a new
 *             owned window when the Audio panel opens)
 *   refused:  ファイル > 別名で保存 > 別名で保存... — the same command
 *             the vehicle PoC proved dispatches, now gated by scope
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/menu/invoke-gated.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/menu-invoke-gated-509.json
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-menu-invoke-gated: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { install: undefined, out: undefined, timeoutMs: 300_000, readinessTimeoutMs: 120_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-menu-invoke-gated/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 600)}`);
  };
  const emit = () => {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`evidence written: ${outPath}`);
  };

  const install = resolveInstall(process.platform, { installDir: options.install });
  const preexisting = psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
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
      execFileSync("/usr/bin/osascript", ["-e", `tell application "${appPath}" to activate`], { timeout: 15_000 });
    } catch { /* best-effort */ }
  };

  const transport = new api.ScriptInvocationTransport({ install });
  const launchPromise = AfterEffects.launch({
    transport,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  }).then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: e }));
  const launchOutcome = await launchPromise;
  if (!launchOutcome.ok) {
    evidence.outcome = "failed";
    evidence.reason = `launch: ${String(launchOutcome.error?.message ?? launchOutcome.error).slice(0, 300)}`;
    emit();
    return;
  }

  let ae = null;
  try {
    ae = launchOutcome.value;
    const target = ae.recoveryTarget();
    if (target === null) {
      evidence.outcome = "failed";
      evidence.reason = "recoveryTarget() is null";
      emit();
      return;
    }
    step("launch", { pid: target.pid });
    await sleep(5000);
    activateApp();
    await sleep(2000);

    const bar = ae.menuBar();
    step("menu-capabilities", ae.menuBarCapabilities());

    const censusRunner = execFileCensusRunner();
    const ownedWindowNums = () => {
      const c = windowServerCensus(censusRunner);
      if (!c.available) return new Set();
      return new Set(c.windows.filter((w) => w.pid === target.pid && w.onScreen).map((w) => w.windowNumber));
    };

    // --- Allowed scope: ウィンドウ > オーディオ toggle. ---
    const audioLocator = { menuPath: ["ウィンドウ"], itemTitle: "オーディオ" };
    const foundAudio = await bar.find(audioLocator);
    step("audio-resolved", { titles: foundAudio.titles ?? null, path: foundAudio.node?.path ?? null });
    const beforeNums = ownedWindowNums();
    activateApp();
    await sleep(400);
    const t1 = Date.now();
    let allowedResult = null;
    let allowedError = null;
    try {
      allowedResult = await bar.invoke(audioLocator);
    } catch (error) {
      allowedError = `${error?.name ?? "Error"}: ${String(error?.message ?? error).slice(0, 200)}`;
    }
    step("invoke-allowed", { ms: Date.now() - t1, result: allowedResult ? "invoked" : null, error: allowedError });
    // The Audio panel opening is a census-visible effect; poll briefly.
    let panelWindow = null;
    for (let i = 0; i < 20 && panelWindow === null; i += 1) {
      await sleep(500);
      const now = ownedWindowNums();
      const fresh = [...now].filter((n) => !beforeNums.has(n));
      if (fresh.length > 0) panelWindow = fresh;
    }
    step("allowed-effect", { newWindowNumbers: panelWindow });

    // --- Refused scope: ファイル > 別名で保存 > 別名で保存... ---
    const saveAsLocator = { menuPath: ["ファイル", "別名で保存"], itemTitle: "別名で保存..." };
    let refusedError = null;
    try {
      await bar.find(saveAsLocator);
      await bar.invoke(saveAsLocator);
    } catch (error) {
      refusedError = `${error?.name ?? "Error"}: ${String(error?.message ?? error).slice(0, 300)}`;
    }
    step("invoke-refused", { error: refusedError });

    evidence.result = {
      allowedInvoked: allowedResult !== null,
      allowedError,
      panelWindowAppeared: panelWindow !== null,
      refusedError,
      refusedIsGate: typeof refusedError === "string" && refusedError.includes("mutation gate"),
    };
    evidence.outcome =
      allowedResult !== null && refusedError !== null && refusedError.includes("mutation gate")
        ? "pass"
        : "partial";
  } catch (error) {
    evidence.outcome = "failed";
    evidence.reason = String(error?.message ?? error).slice(0, 400);
    step("error", { message: evidence.reason });
  } finally {
    if (ae !== null) {
      try {
        await ae.close({ timeoutMs: 30_000, unsavedChanges: "discard" });
        step("closed", {});
      } catch (closeError) {
        step("close-error", { message: String(closeError?.message ?? closeError).slice(0, 300) });
      }
    }
    emit();
  }
}

await main();
