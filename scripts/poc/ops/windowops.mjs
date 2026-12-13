#!/usr/bin/env node
/**
 * Issue #563 real-host verification: the PRODUCTION `ae.windowOps()`
 * path — state → move → resize → minimize → restore → maximize →
 * restore, plus the `focus` refusal — against an owned After Effects
 * 2027, through the production `windowOpsMutationGate()` (#563 class
 * decision: move/resize/minimize/restore/maximize permitted,
 * focus still refused).
 *
 * It REFUSES to run when the target install already has an in-scope
 * After Effects process — it never attaches to or disturbs an
 * instance it did not start, and it never mutates a foreign AE.
 *
 * Requires `npm run build` first (drives `dist/`).
 *
 * Usage:
 *   node scripts/poc/ops/windowops.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/windowops-e2e-563.json
 *
 * Outcome is one JSON document on stdout (and `--out` when given).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");

const api = await import(distIndex);
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);

function fail(message) {
  console.error(`poc-windowops-e2e: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { install: undefined, out: undefined, readinessTimeoutMs: 240_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) {
    fail("--install <dir> is required (this PoC never guesses an install)");
  }
  if (!Number.isFinite(options.readinessTimeoutMs) || options.readinessTimeoutMs <= 0) {
    fail("--readiness-timeout-ms must be a positive number");
  }
  return options;
}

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

function framesAgree(a, b, tolerance = 6) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

function emit(evidence, options) {
  const text = JSON.stringify(evidence, null, 2);
  if (options.out !== undefined) {
    writeFileSync(options.out, `${text}\n`, "utf-8");
  }
  console.log(text);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const evidence = {
    schema: "a8n.poc-windowops-e2e/v1",
    issue: 563,
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
    outcome: "fail",
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
  };

  // --- Pre-flight: refuse if the target install already runs AE. ---
  const { resolveInstall, macAppBundle } = await import(
    resolve(root, "dist", "driver", "hosts", "install-path.js")
  );
  const install = resolveInstall(process.platform, {
    installDir: options.install,
  });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason =
      `${preexisting.length} in-scope instance(s) of ${install.executable} already ` +
      "running; an owned launch would attach to them, which this PoC never does";
    emit(evidence, options);
    return;
  }

  const ae = await AfterEffects.launch({
    installDir: options.install,
    timeoutMs: 300_000,
    readinessTimeoutMs: options.readinessTimeoutMs,
  });
  step("launch", {
    pid: ae.recoveryTarget()?.pid ?? null,
    info: ae.info(),
  });

  try {
    const target = ae.recoveryTarget();
    if (target === null) {
      throw new Error("recoveryTarget() is null; no owned pid/session attested");
    }
    step("recovery-target", { pid: target.pid });

    // AE only vends its AX window enumeration after the app has been
    // frontmost at least once (#406/#357). Probe through the real
    // resolve path first — a fresh owned launch is usually already
    // frontmost — and only spend the activation loop when the listing
    // is still empty.
    const workdir = mkdtempSync(join(tmpdir(), "ae-a8n-windowops-e2e-"));
    const probePath = writeScript(workdir, "axprobe.scpt", AX_PROBE_SCRIPT);
    const activatePath = writeScript(workdir, "axactivate.scpt", AX_ACTIVATE_SCRIPT);
    const pidText = String(target.pid);
    step("ax-baseline", runOsascript(probePath, [pidText]));
    const bundlePath = macAppBundle(install.executable);
    // AE 2027 vends its main window as AXLayoutArea/AXDialog (the #548
    // main-window shape), not AXWindow — measured via `window-ops
    // state --pid` on a fresh owned launch: 6 floating palettes +
    // exactly one AXDialog titled with the project name.
    const ops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
    let before = null;
    try {
      before = await ops.state();
    } catch {
      before = null;
    }
    if (before === null) {
      for (let i = 0; i < 12 && before === null; i += 1) {
        step(`ax-activate-${i}`, runOsascript(activatePath, [pidText]));
        if (bundlePath !== null) {
          execFileSync("/usr/bin/open", [bundlePath], {
            stdio: "pipe",
            timeout: 30_000,
          });
        }
        await new Promise((r) => setTimeout(r, 1500));
        step(`ax-probe-${i}`, runOsascript(probePath, [pidText]));
        try {
          before = await ops.state();
        } catch {
          before = null;
        }
      }
    }
    if (before === null) {
      throw new Error("windowOps state never resolved a window after activation attempts");
    }
    step("state-before", {
      title: before.window?.title ?? null,
      frame: before.window?.frame ?? null,
      attribution: before.attribution,
      resolution: before.resolution,
      miniaturized: before.window?.miniaturized ?? null,
    });
    if (before.attribution !== "owned") {
      throw new Error(`attribution is ${before.attribution}, not owned — refusing`);
    }
    const frame0 = before.window?.frame;
    if (frame0 === null || frame0 === undefined) {
      throw new Error("resolved window has no readable frame");
    }

    const results = {};
    const attempt = async (op, fn) => {
      try {
        const r = await fn();
        results[op] = { verdict: r?.verdict ?? "returned", detail: r?.detail ?? null };
        return r;
      } catch (error) {
        results[op] = {
          verdict: null,
          error: {
            code: error?.code ?? null,
            message: String(error?.message ?? error).slice(0, 300),
          },
        };
        return null;
      }
    };

    // move: shift by (+80,+60), then measure.
    const moved = { x: frame0.x + 80, y: frame0.y + 60 };
    await attempt("move", () => ops.move(moved));
    const afterMove = await ops.state().catch(() => null);
    step("op-move", {
      verdict: results.move?.verdict ?? null,
      error: results.move?.error ?? null,
      requested: moved,
      frame: afterMove?.window?.frame ?? null,
    });

    // resize: shrink to 60% keeping position.
    const resized = {
      width: Math.round(frame0.width * 0.6),
      height: Math.round(frame0.height * 0.6),
    };
    await attempt("resize", () => ops.resize(resized));
    const afterResize = await ops.state().catch(() => null);
    step("op-resize", {
      verdict: results.resize?.verdict ?? null,
      error: results.resize?.error ?? null,
      requested: resized,
      frame: afterResize?.window?.frame ?? null,
    });

    // minimize → restore (each isolated: a failed minimize must not
    // block the remaining ops).
    await attempt("minimize", () => ops.minimize());
    const afterMin = await ops.state().catch(() => null);
    step("op-minimize", {
      verdict: results.minimize?.verdict ?? null,
      error: results.minimize?.error ?? null,
      miniaturized: afterMin?.window?.miniaturized ?? null,
    });
    await attempt("restore", () => ops.restore());
    const afterRestore = await ops.state().catch(() => null);
    step("op-restore", {
      verdict: results.restore?.verdict ?? null,
      error: results.restore?.error ?? null,
      miniaturized: afterRestore?.window?.miniaturized ?? null,
      frame: afterRestore?.window?.frame ?? null,
    });

    // maximize → back to the original frame via move+resize.
    await attempt("maximize", () => ops.maximize());
    const afterMax = await ops.state().catch(() => null);
    step("op-maximize", {
      verdict: results.maximize?.verdict ?? null,
      error: results.maximize?.error ?? null,
      frame: afterMax?.window?.frame ?? null,
    });
    await attempt("reset-move", () => ops.move({ x: frame0.x, y: frame0.y }));
    await attempt("reset-resize", () =>
      ops.resize({ width: frame0.width, height: frame0.height }),
    );
    const afterReset = await ops.state().catch(() => null);
    step("op-reset", {
      frame: afterReset?.window?.frame ?? null,
      matchesOriginal: framesAgree(afterReset?.window?.frame ?? null, frame0),
    });

    // focus: must refuse through the production gate.
    try {
      await ops.focus();
      step("op-focus", { refused: false });
      evidence.focusRefused = false;
    } catch (error) {
      step("op-focus", {
        refused: true,
        code: error?.code ?? null,
        message: String(error?.message ?? error).slice(0, 300),
      });
      evidence.focusRefused = error?.code === "refused";
    }

    // Honest verdicts. move/resize are the ops the #357 vehicle
    // already proved; restore/maximize/minimize are recorded with
    // whatever the real host did — a vehicle `failed`/`indeterminate`
    // is honest evidence, not a script failure. The scenario passes
    // when the proven ops performed, focus refused, and the window
    // frame returned to its original geometry.
    evidence.opResults = results;
    evidence.resetMatchesOriginal = framesAgree(
      afterReset?.window?.frame ?? null,
      frame0,
    );
    const proven = ["move", "resize"].every((op) => results[op]?.verdict === "performed");
    evidence.outcome =
      proven && evidence.focusRefused === true && evidence.resetMatchesOriginal === true
        ? "pass"
        : "fail";
  } catch (error) {
    evidence.error = {
      name: error?.name ?? null,
      message: String(error?.message ?? error).slice(0, 500),
      code: error?.code ?? null,
    };
    evidence.outcome = "fail";
  } finally {
    try {
      await ae.close({ unsavedChanges: "discard" });
      step("close", { closed: true });
    } catch (error) {
      step("close", {
        closed: false,
        error: String(error?.message ?? error).slice(0, 300),
      });
    }
  }

  // Post-flight census: no owned instance may remain.
  const post = inScopeAEPids(install);
  step("postflight", { remaining: post });
  evidence.remainingInstances = post;
  emit(evidence, options);
}

await main();
