#!/usr/bin/env node
/**
 * Real-host PoC for #462 dialog perception: launch an OWNED AE, run the
 * public `ae.guiState({ readings: true })` path, and record every
 * DialogReading the AX∪census union produced — including honest
 * `unreadable` answers. Read-only: no press, no mutation, no lease.
 *
 *   node scripts/poc/dialog/readings.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-2026-12-01/dialog-readings.json
 *
 * `--crash-relaunch` additionally SIGKILLs the launched pid and relaunches
 * once to try to surface the AX-invisible BirthPrefs/crash-repair modal —
 * the canonical census-only surface. The relaunch goes through the same
 * public launch path; if the modal blocks readiness the script records
 * the typed failure honestly rather than working around it.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const { AfterEffects } = await import(distIndex);
const { psProcesses } = await import(distHostProcesses);

function fail(message) {
  console.error(`poc-dialog-readings: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { install: null, out: null, crashRelaunch: false, readinessTimeoutMs: 240_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--crash-relaunch") options.crashRelaunch = true;
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else fail(`unknown argument "${arg}"`);
  }
  if (options.install === null) fail("--install <dir> is required");
  if (options.out === null) fail("--out <path> is required");
  return options;
}

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

function emit(evidence, options) {
  const text = JSON.stringify(evidence, null, 2);
  writeFileSync(options.out, `${text}\n`, "utf-8");
  console.log(text);
}

async function readOnce(ae, step, evidence) {
  const started = Date.now();
  try {
    const report = await ae.guiState({ readings: true });
    evidence.steps.push({
      name: step,
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      status: report.status,
      reason: report.reason ?? null,
      axSuspect: report.axSuspect ?? null,
      windowCount: report.windows?.length ?? null,
      unaccountedCensusCount: report.axUnaccountedCensusWindows?.length ?? null,
      readingCount: report.dialogReadings?.length ?? null,
      readings: report.dialogReadings ?? null,
      windows: (report.windows ?? []).map((w) => ({
        index: w.index,
        title: w.title ?? null,
        role: w.role ?? null,
        subrole: w.subrole ?? null,
        censusAttribution: w.censusAttribution ?? null,
        blocking: w.blocking ?? null,
      })),
      unaccountedCensus: report.axUnaccountedCensusWindows ?? null,
    });
    return report;
  } catch (error) {
    evidence.steps.push({
      name: step,
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      status: "error",
      error: {
        name: error?.name ?? null,
        message: String(error?.message ?? error).slice(0, 400),
        code: error?.code ?? null,
      },
    });
    return null;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const evidence = {
    schema: "a8n.poc-dialog-readings/v1",
    issue: 462,
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
    outcome: "fail",
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
  };

  const { resolveInstall } = await import(
    resolve(root, "dist", "driver", "hosts", "install-path.js")
  );
  const install = resolveInstall(process.platform, { installDir: options.install });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason =
      `${preexisting.length} in-scope instance(s) already running; ` +
      "an owned launch would attach to them, which this PoC never does";
    emit(evidence, options);
    return;
  }

  const launchOpts = {
    installDir: options.install,
    timeoutMs: 300_000,
    readinessTimeoutMs: options.readinessTimeoutMs,
  };

  let ae = await AfterEffects.launch(launchOpts);
  step("launch", { pid: ae.recoveryTarget()?.pid ?? null });

  try {
    const target = ae.recoveryTarget();
    if (target === null) {
      throw new Error("recoveryTarget() is null; no owned pid/session attested");
    }
    step("recovery-target", { pid: target.pid });

    // Phase A: readings on the normal owned instance.
    await readOnce(ae, "guiState-readings-normal", evidence);

    if (options.crashRelaunch) {
      // Phase B: SIGKILL arms the BirthPrefs/crash-repair modal on next
      // launch — the canonical AX-invisible census surface (#462).
      const pid = target.pid;
      process.kill(pid, "SIGKILL");
      step("sigkill", { pid, at: new Date().toISOString() });
      await new Promise((r) => setTimeout(r, 3000));
      try {
        ae = await AfterEffects.launch(launchOpts);
        step("relaunch", { pid: ae.recoveryTarget()?.pid ?? null });
        await readOnce(ae, "guiState-readings-after-crash", evidence);
      } catch (error) {
        step("relaunch-failed", {
          error: {
            name: error?.name ?? null,
            message: String(error?.message ?? error).slice(0, 500),
            readiness: error?.readiness ?? null,
          },
        });
      }
    }

    // Honest outcome: pass when at least one readings report was
    // produced without error. An empty union is still an honest answer,
    // but the point of this PoC is readings on real surfaces — require
    // the pipeline to have run (status observed/unavailable are both
    // recorded; `error` means the op itself threw).
    const reports = evidence.steps.filter(
      (s) => s.readingCount !== undefined || s.status === "error",
    );
    const totalReadings = reports.reduce((n, s) => n + (s.readingCount ?? 0), 0);
    // Pass requires the pipeline to have produced at least one reading —
    // an all-empty union would not evidence the substrate on a real host.
    evidence.outcome =
      reports.length > 0 &&
      reports.every((s) => s.status !== "error") &&
      totalReadings > 0
        ? "pass"
        : "fail";
    evidence.summary = {
      reports: reports.length,
      totalReadings,
    };
  } finally {
    try {
      await ae.close();
      step("close", { closed: true });
    } catch (error) {
      step("close", {
        closed: false,
        error: String(error?.message ?? error).slice(0, 300),
      });
      // A SIGKILLed-then-relaunched host that wedged on BirthPrefs may
      // refuse quit; leave it for the operator rather than force-kill
      // silently — postflight records what remains.
    }
    const remaining = inScopeAEPids(install);
    step("postflight", { remaining });
    evidence.remainingInstances = remaining;
    if (evidence.outcome === "pass" && remaining.length === 0) {
      // keep pass
    } else if (evidence.outcome === "pass" && remaining.length > 0) {
      evidence.outcome = "partial";
      evidence.reason = `readings produced but ${remaining.length} instance(s) remain`;
    }
  }

  emit(evidence, options);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
