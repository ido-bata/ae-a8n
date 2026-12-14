#!/usr/bin/env node
/**
 * Issue #346 / #380 real-host verification: the stills evidence lane —
 * `panel().capture()` producing an original artifact AND binding it
 * into the `ae-a8n.gui-evidence/v1` index as a `screen-still` with the
 * `panel.capture` operation row and requestId linkage consumers join on.
 *
 * Asserts on owned AE 2027 through the PRODUCTION surfaces:
 *   - capture returns kind "original" with a real PNG under artifactsDir;
 *   - the index gains a `screen-still` artifact whose operationIds bind
 *     the capture op, the file exists at the recorded relative path;
 *   - `ae.evidence.joinOperation(requestId)` surfaces the still on the
 *     screen channel (render channel honestly absent for a non-render op).
 *
 * Outcome is `pass` only when every check holds on the real host.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/evidence/stills.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/evidence-346-stills.json
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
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
  console.error(`poc-evidence-stills: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms")
      options.readinessTimeoutMs = Number(argv[++i]);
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-evidence-346-stills/v1",
    issues: [346, 380, 381],
    recordedAt: new Date().toISOString(),
    install: options.install,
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

    // Same AX readiness dance as poc-evidence-346.
    const workdir = mkdtempSync(join(tmpdir(), "ae-a8n-stills-346-"));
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
    step("main-window", {
      title: winState.window?.title ?? null,
      frame: winState.window?.frame ?? null,
    });

    // Identify the owned panel, then capture through the production
    // `panel.capture()` — the single stills vehicle that binds into the
    // evidence index (#380).
    const surface = ae.panel({ role: "AXLayoutArea", subrole: "AXDialog" });
    // Attribution is census-timing sensitive: a foreign AE window at an
    // identical frame can stamp "unmatched" on one pass and "owned" on
    // the next (observed across runs). Retry briefly; if the role
    // locator stays unmatched but yielded a windowNumber, re-resolve by
    // that strongest locator — it is census-pid-verified by construction.
    let identified = null;
    let winningSurface = null;
    for (let i = 0; i < 6 && identified === null; i += 1) {
      try {
        const candidate = await surface.identify();
        step(`panel-identify-${i}`, {
          attribution: candidate.surface?.attribution ?? null,
          windowNumber: candidate.surface?.windowNumber ?? null,
        });
        if (candidate.surface?.attribution === "owned") {
          identified = candidate;
          winningSurface = surface;
        } else if (
          candidate.surface?.windowNumber !== null &&
          candidate.surface?.windowNumber !== undefined
        ) {
          try {
            const byNumberSurface = ae.panel({
              windowNumber: candidate.surface.windowNumber,
            });
            const byNumber = await byNumberSurface.identify();
            step(`panel-identify-by-number-${i}`, {
              attribution: byNumber.surface?.attribution ?? null,
              windowNumber: byNumber.surface?.windowNumber ?? null,
            });
            if (byNumber.surface?.attribution === "owned") {
              identified = byNumber;
              winningSurface = byNumberSurface;
            }
          } catch (error) {
            step(`panel-identify-by-number-${i}-error`, {
              error: String(error?.message ?? error).slice(0, 200),
            });
          }
        }
      } catch (error) {
        step(`panel-identify-${i}-error`, {
          error: String(error?.message ?? error).slice(0, 200),
        });
      }
      if (identified === null) {
        // The #406 non-vending shape: AX lists zero windows while the
        // census sees them — and census-timing can also stamp a twin
        // frame "unmatched". Re-run the activation dance (frontmost +
        // `open`) each failed pass; it is what restores AX
        // serviceability.
        step(`ax-activate-retry-${i}`, runOsascript(activatePath, [pidText]));
        if (bundlePath !== null) {
          try {
            execFileSync("/usr/bin/open", [bundlePath], {
              stdio: "pipe",
              timeout: 30_000,
            });
          } catch {
            /* open failure is reported by the next identify attempt */
          }
        }
        await sleep(1500);
      }
    }
    if (identified === null || winningSurface === null) {
      throw new Error("panel never resolved with owned attribution");
    }
    step("panel-identify", {
      attribution: identified.surface?.attribution ?? null,
      windowNumber: identified.surface?.windowNumber ?? null,
    });

    const capture = await winningSurface.capture();
    step("capture", {
      kind: capture.kind,
      vehicle: capture.vehicle,
      operationId: capture.operationId,
      capturedAt: capture.capturedAt,
      path: capture.original?.path ?? null,
      bytes: capture.original?.bytes ?? null,
      sha256: capture.original?.sha256 ?? null,
    });

    // Two ids exist for one capture: the observeOp telemetry requestId
    // (`req-…`, on the wrapper trace row) and the evidence envelope id
    // (`nextRequestId()` UUID) the stills binder mints — the index
    // `operations[]`/`operationIds` rows key on the latter, and the
    // evidence trace row carries `result.evidenceId`. Find both honestly.
    const telemetryRow = [...ae.traceEvents]
      .reverse()
      .find(
        (e) =>
          e.op === "panel.capture" &&
          e.status === "ok" &&
          typeof e.requestId === "string",
      );
    const evidenceTraceRow = [...ae.traceEvents]
      .reverse()
      .find(
        (e) =>
          e.op === "panel.capture" &&
          e.status === "ok" &&
          e.result?.evidenceId !== undefined,
      );
    step("capture-request-ids", {
      telemetryRequestId: telemetryRow?.requestId ?? null,
      evidenceTraceRequestId: evidenceTraceRow?.requestId ?? null,
      evidenceId: evidenceTraceRow?.result?.evidenceId ?? null,
    });

    // Reload the index fresh — the same document consumers read.
    const doc = ae.evidence.document();
    const stillArtifact = (doc?.artifacts ?? []).find(
      (a) => a.kind === "screen-still",
    );
    step("still-artifact", stillArtifact ?? null);
    const captureOp = (doc?.operations ?? []).find(
      (o) => o.op === "panel.capture",
    );
    const envelopeRequestId = captureOp?.requestId ?? null;
    step("capture-operation", captureOp ?? null);
    step("envelope-request-id", { requestId: envelopeRequestId });

    check(
      "capture-original",
      capture.kind === "original" &&
        typeof capture.original?.path === "string" &&
        (capture.original?.bytes ?? 0) > 0,
      {
        kind: capture.kind,
        vehicle: capture.vehicle,
        bytes: capture.original?.bytes ?? null,
        path: capture.original?.path ?? null,
      },
    );
    check(
      "still-artifact-bound",
      stillArtifact !== undefined &&
        typeof stillArtifact.path === "string" &&
        (stillArtifact.operationIds ?? []).length > 0,
      stillArtifact === undefined
        ? "no screen-still artifact in index"
        : {
            id: stillArtifact.id,
            path: stillArtifact.path,
            operationIds: stillArtifact.operationIds,
            sha256: stillArtifact.sha256 ?? null,
          },
    );
    check(
      "artifact-file-exists",
      stillArtifact !== undefined &&
        typeof stillArtifact.path === "string" &&
        statSync(
          join(ae.artifactsDir, stillArtifact.path),
          { throwIfNoEntry: false },
        )?.isFile() === true,
      { path: stillArtifact?.path ?? null },
    );
    check(
      "evidence-trace-row",
      evidenceTraceRow !== undefined &&
        evidenceTraceRow.result?.evidenceId === stillArtifact?.id,
      {
        evidenceId: evidenceTraceRow?.result?.evidenceId ?? null,
        stillId: stillArtifact?.id ?? null,
        traceRequestId: evidenceTraceRow?.requestId ?? null,
      },
    );
    check(
      "capture-op-row",
      captureOp !== undefined,
      captureOp === undefined
        ? "no panel.capture row in index operations"
        : { op: captureOp.op ?? null, coverage: captureOp.coverage ?? null },
    );

    // Same-run join: the still satisfies the screen channel; the render
    // channel is honestly absent for a non-render op — record the join
    // verdict verbatim rather than forcing verified:true.
    let joinResult = null;
    if (envelopeRequestId !== null) {
      joinResult = ae.evidence.joinOperation(envelopeRequestId);
    }
    step("join", joinResult);
    check(
      "join-screen-channel",
      joinResult !== null &&
        (joinResult.screenArtifacts ?? []).some(
          (a) => a.id === stillArtifact?.id,
        ),
      joinResult === null
        ? "joinOperation returned null"
        : {
            verified: joinResult.sameRun?.verified ?? null,
            screenArtifacts: (joinResult.screenArtifacts ?? []).map(
              (a) => a.id,
            ),
            failingChecks: (joinResult.sameRun?.checks ?? [])
              .filter((c) => !c.ok)
              .map((c) => c.name),
          },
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
