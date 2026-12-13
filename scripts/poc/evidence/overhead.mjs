#!/usr/bin/env node
/**
 * Issue #346 spec §11: recording overhead measurement on the real host.
 *
 * Measures, on owned AE 2027 through the PRODUCTION `ae.record` /
 * `ae.panel` / `ae.windowOps` surfaces:
 *
 *   - `requestedFps` vs `achievedFps`, `droppedFrames`, encode CPU share
 *     (from the SCStream receipt via `document.captureStats`);
 *   - added latency to a concurrent GUI op — `panel.measure()` (observe)
 *     and `windowOps.move()` (mutate) timed N iterations unrecorded vs
 *     the same N inside a covering `window`-scope segment, reported as
 *     `measuredOverheadMs` with medians, never a bare single number;
 *   - capture-to-index latency where the receipts expose it.
 *
 * Outcome is `pass` when the segment delivered and all numbers were
 * honestly collected (the measurement itself is the deliverable; the
 * budget verdict is reported, not gated). `fail` on harness errors.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/evidence/overhead.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/evidence-346-overhead.json
 */
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");

const api = await import(distIndex);
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall, macAppBundle } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-evidence-overhead: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
    samples: 12,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms")
      options.readinessTimeoutMs = Number(argv[++i]);
    else if (arg === "--samples") options.samples = Number(argv[++i]);
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const AX_PROBE_SCRIPT = `on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    set procs to (every application process whose unix id is targetPid)
    if (count of procs) is 0 then return "MISSING"
    set p to item 1 of procs
    set wc to count of windows of p
    set fmostVal to "unknown"
    try
      set fmostVal to frontmost of p
    end try
    return "windowsClass=" & wc & " frontmost=" & fmostVal
  end tell
end run
`;

const AX_ACTIVATE_SCRIPT = `on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    set procs to (every application process whose unix id is targetPid)
    if (count of procs) is 0 then return "MISSING"
    set p to item 1 of procs
    try
      set frontmost of p to true
      return "FRONTMOST-SET"
    on error errMsg
      return "FRONTMOST-FAIL " & errMsg
    end try
  end tell
end run
`;

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

function writeScript(workdir, name, source) {
  const path = join(workdir, name);
  writeFileSync(path, source, "utf-8");
  return path;
}

function runOsascript(scriptPath, args) {
  try {
    const out = execFileSync("/usr/bin/osascript", [scriptPath, ...args], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    return { ok: true, output: out.trim() };
  } catch (error) {
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(samples) {
  const ok = samples.filter((s) => s.ok).map((s) => s.ms);
  const failed = samples.filter((s) => !s.ok);
  return {
    n: samples.length,
    ok: ok.length,
    failed: failed.length,
    failures: failed.map((s) => s.error),
    minMs: ok.length ? Math.min(...ok) : null,
    medianMs: median(ok),
    maxMs: ok.length ? Math.max(...ok) : null,
    meanMs: ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null,
    samplesMs: ok,
  };
}

async function timed(fn) {
  const t0 = performance.now();
  try {
    await fn();
    return { ok: true, ms: performance.now() - t0 };
  } catch (error) {
    return {
      ok: false,
      ms: performance.now() - t0,
      error: String(error?.message ?? error).slice(0, 200),
    };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-evidence-346-overhead/v1",
    issues: [346],
    specSection: "specs/gui-evidence.md §11",
    recordedAt: new Date().toISOString(),
    install: options.install,
    samplesPerPhase: options.samples,
    checks: {},
    steps: [],
    outcome: "fail",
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
  const check = (name, ok, detail) => {
    evidence.checks[name] = { ok, detail };
    console.log(
      `check ${name}: ${ok ? "PASS" : "FAIL"} — ${JSON.stringify(detail).slice(0, 400)}`,
    );
  };

  // --- Pre-flight: refuse if the target install already runs AE. ---
  const install = resolveInstall(process.platform, {
    installDir: options.install,
  });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason =
      `${preexisting.length} in-scope instance(s) already running; an owned ` +
      "launch would attach to them, which this PoC never does";
    emit();
    return;
  }

  const ae = await AfterEffects.launch({
    installDir: options.install,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  });
  step("launch", { pid: ae.recoveryTarget()?.pid ?? null });

  try {
    const target = ae.recoveryTarget();
    if (target === null) {
      throw new Error("recoveryTarget() is null; no owned pid/session attested");
    }

    // Same AX readiness dance as poc-evidence-346: AE vends its window
    // enumeration only after the app has been frontmost once.
    const workdir = mkdtempSync(join(tmpdir(), "ae-a8n-overhead-346-"));
    const probePath = writeScript(workdir, "axprobe.scpt", AX_PROBE_SCRIPT);
    const activatePath = writeScript(workdir, "axactivate.scpt", AX_ACTIVATE_SCRIPT);
    const pidText = String(target.pid);
    step("ax-baseline", runOsascript(probePath, [pidText]));
    const bundlePath = macAppBundle(install.executable);
    const ops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
    let winState = null;
    try {
      winState = await ops.state();
    } catch {
      winState = null;
    }
    if (winState === null) {
      for (let i = 0; i < 12 && winState === null; i += 1) {
        step(`ax-activate-${i}`, runOsascript(activatePath, [pidText]));
        if (bundlePath !== null) {
          try {
            execFileSync("/usr/bin/open", [bundlePath], {
              stdio: "pipe",
              timeout: 30_000,
            });
          } catch (error) {
            step(`ax-open-${i}`, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await sleep(1500);
        try {
          winState = await ops.state();
        } catch {
          winState = null;
        }
      }
    }
    if (winState === null) {
      throw new Error("windowOps state never resolved after activation attempts");
    }
    const mainFrame = winState.window?.frame ?? null;
    step("main-window", {
      title: winState.window?.title ?? null,
      frame: mainFrame,
    });
    if (mainFrame === null) throw new Error("resolved window has no frame");

    // Panel surface for the observe-class op; window scope needs an
    // owned PanelTarget, same as poc-evidence-346.
    let panelSurface = null;
    let panelTarget = null;
    try {
      panelSurface = ae.panel({ role: "AXLayoutArea", subrole: "AXDialog" });
      panelTarget = await panelSurface.identify();
    } catch (error) {
      step("panel-identify", {
        ok: false,
        error: String(error?.message ?? error).slice(0, 300),
      });
    }
    step("panel-identify", {
      ok: panelTarget !== null,
      attribution: panelTarget?.surface?.attribution ?? null,
    });
    if (panelSurface === null || panelTarget === null) {
      throw new Error("panel surface/identify failed; cannot measure panel.measure");
    }
    const coverScope =
      panelTarget.surface?.attribution === "owned"
        ? { kind: "window", window: panelTarget }
        : { kind: "display" };

    const sessionKind =
      ae.evidence.document()?.session?.sessionKind === "isolated"
        ? "isolated"
        : "console";
    const grant = {
      scopes: coverScope.kind === "window" ? ["window", "display"] : ["display"],
      sessionKinds: [sessionKind],
      grantedBy: "poc-evidence-346-overhead",
    };
    step("grant", grant);

    const N = options.samples;
    const measureOnce = () => panelSurface.measure();
    const moveOnce = async () => {
      await ops.move({ x: mainFrame.x + 30, y: mainFrame.y + 20 });
      await ops.move({ x: mainFrame.x, y: mainFrame.y });
    };

    /* Phase A — unrecorded baseline. */
    step("phase-a-start", { op: "panel.measure", n: N });
    const baselineMeasure = [];
    for (let i = 0; i < N; i += 1) baselineMeasure.push(await timed(measureOnce));
    const baselineMove = [];
    for (let i = 0; i < Math.max(3, Math.floor(N / 3)); i += 1)
      baselineMove.push(await timed(moveOnce));
    step("phase-a-done", {
      measure: summarize(baselineMeasure),
      move: summarize(baselineMove),
    });

    /* Phase B — same ops inside a covering segment. */
    const seg = await ae.record.start(coverScope, {
      authorization: grant,
      fps: 30,
      maxDurationMs: 180_000,
    });
    const segmentId = seg.id ?? seg.segmentId;
    step("segment-started", { id: segmentId, scope: coverScope.kind });
    if (typeof segmentId !== "string") {
      throw new Error(`record.start returned no segment id: ${JSON.stringify(seg)}`);
    }

    step("phase-b-start", { op: "panel.measure", n: N });
    const recordedMeasure = [];
    for (let i = 0; i < N; i += 1)
      recordedMeasure.push(await timed(measureOnce));
    const recordedMove = [];
    const moveN = Math.max(3, Math.floor(N / 3));
    for (let i = 0; i < moveN; i += 1)
      recordedMove.push(await timed(moveOnce));
    step("phase-b-done", {
      measure: summarize(recordedMeasure),
      move: summarize(recordedMove),
    });

    const stopResult = await ae.record.stop(segmentId);
    step("segment-stopped", {
      playable: stopResult?.segment?.playable ?? null,
      durationMs: stopResult?.segment?.durationMs ?? null,
    });
    await sleep(500);

    const doc = ae.evidence.document();
    const segment = (doc?.segments ?? []).find((s) => s.id === segmentId);
    const captureStats = doc?.captureStats ?? null;
    step("capture-stats", captureStats);
    step("segment", {
      id: segment?.id ?? null,
      playable: segment?.playable ?? null,
      coversOperations: segment?.coversOperations ?? null,
      recorderResidue: segment?.recorderResidue ?? null,
    });

    const mBase = summarize(baselineMeasure);
    const mRec = summarize(recordedMeasure);
    const vBase = summarize(baselineMove);
    const vRec = summarize(recordedMove);
    const overhead = {
      methodology:
        "median latency of N consecutive production-surface calls, " +
        "unrecorded (phase A) vs inside a covering window-scope segment " +
        "(phase B); move samples move the owned main window +30/+20 and " +
        "restore, timed as one unit",
      panelMeasure: {
        baselineMedianMs: mBase.medianMs,
        recordedMedianMs: mRec.medianMs,
        measuredOverheadMs:
          mBase.medianMs !== null && mRec.medianMs !== null
            ? mRec.medianMs - mBase.medianMs
            : null,
      },
      windowOpsMove: {
        baselineMedianMs: vBase.medianMs,
        recordedMedianMs: vRec.medianMs,
        measuredOverheadMs:
          vBase.medianMs !== null && vRec.medianMs !== null
            ? vRec.medianMs - vBase.medianMs
            : null,
      },
    };
    evidence.overhead = overhead;
    step("overhead", overhead);

    // Budget verdict per spec §11 proposal: <5% frame-drop at 30 fps
    // target; op-latency regression reported, judged against noise.
    const achievedFps = captureStats?.achievedFps ?? null;
    const requestedFps = captureStats?.requestedFps ?? 30;
    const droppedFrames = captureStats?.droppedFrames ?? null;
    const encodeCpu = captureStats?.encodeCpu ?? null;
    const fpsRatio =
      achievedFps !== null && requestedFps ? achievedFps / requestedFps : null;
    const budget = {
      requestedFps,
      achievedFps,
      fpsRatio,
      droppedFrames,
      encodeCpuFraction: encodeCpu,
      // droppedFrames is honestly null on this backend (receipt
      // frameStatuses are informational only) — frame-drop budget is
      // therefore judged on achieved/requested fps ratio.
      frameDropBudget: "indeterminate (droppedFrames unreported); fpsRatio is the proxy",
      opLatency: "reported as measuredOverheadMs; negative = faster under recording (noise)",
    };
    evidence.budget = budget;
    step("budget", budget);

    check(
      "segment-delivered",
      segment !== undefined && segment.playable === true,
      { playable: segment?.playable ?? null, file: segment?.file ?? null },
    );
    check(
      "capture-stats-collected",
      captureStats !== null && achievedFps !== null,
      captureStats,
    );
    check(
      "overhead-measured",
      mBase.medianMs !== null &&
        mRec.medianMs !== null &&
        vBase.medianMs !== null &&
        vRec.medianMs !== null &&
        mBase.failed === 0 &&
        mRec.failed === 0,
      {
        measureOverheadMs: overhead.panelMeasure.measuredOverheadMs,
        moveOverheadMs: overhead.windowOpsMove.measuredOverheadMs,
        measureFailures: { baseline: mBase.failed, recorded: mRec.failed },
      },
    );
    check(
      "no-recorder-residue",
      segment?.recorderResidue === "none" || segment?.recorderResidue === undefined,
      { recorderResidue: segment?.recorderResidue ?? null },
    );

    const allOk = Object.values(evidence.checks).every((c) => c.ok);
    evidence.outcome = allOk ? "pass" : "partial";
  } catch (error) {
    evidence.error = String(error?.stack ?? error?.message ?? error);
    evidence.outcome = "fail";
  } finally {
    try {
      await ae.close({ unsavedChanges: "discard" });
      step("closed", {});
    } catch (error) {
      step("close-error", {
        error: String(error?.message ?? error).slice(0, 300),
      });
    }
  }
  emit();
  process.exit(evidence.outcome === "pass" ? 0 : 1);
}

await main();
