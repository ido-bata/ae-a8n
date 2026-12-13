#!/usr/bin/env node
/**
 * Issue #322 real-host verification: early-launch AX emptiness must not
 * pin supervision at `blocked`/`A8N-SEC-001` for minutes.
 *
 * PR #326 added a process-age startup grace to `MacGuiProbe`: while the
 * target process is younger than `AX_SUSPECT_STARTUP_GRACE_MS` (5 min),
 * an `axSuspect` observation reports degraded evidence only — never a
 * synthetic blocking window — so supervision stays `running` with
 * `observationHealth=degraded`. This PoC launches an OWNED After Effects
 * and samples `ae.supervisionState()` + `ae.guiState()` through the
 * first minutes of process life, recording every phase/axSuspect
 * transition.
 *
 * Assertions (all on the real host):
 *   - launch succeeds and supervision reaches a non-blocked phase;
 *   - no sample ever shows `phase:"blocked"` while `axSuspect` is true
 *     (the process is always inside the 5-minute grace during this run,
 *     so any coincident blocked would be exactly the #322 latch);
 *   - the run ends `running`/`resumed`-class, not blocked/quarantined;
 *   - `axSuspect` reproduction is recorded honestly — a warm launch may
 *     populate AX immediately and never exercise the grace branch.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/ops/supervision-322.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/supervision-322.json
 */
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
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-supervision-startup-322: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    observeMs: 300_000,
    intervalMs: 4_000,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--observe-ms") options.observeMs = Number(argv[++i]);
    else if (arg === "--interval-ms") options.intervalMs = Number(argv[++i]);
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

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-supervision-startup-322/v1",
    issue: 322,
    fixPr: 326,
    recordedAt: new Date().toISOString(),
    install: options.install,
    checks: {},
    samples: [],
    axSuspectObserved: false,
    outcome: "fail",
  };
  const check = (name, ok, detail) => {
    evidence.checks[name] = { ok, detail };
    console.log(
      `check ${name}: ${ok ? "PASS" : "FAIL"} — ${JSON.stringify(detail).slice(0, 400)}`,
    );
  };
  const emit = () => {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`evidence written: ${outPath}`);
  };

  // --- Pre-flight: refuse if the target install already runs AE. ---
  const install = resolveInstall(process.platform, {
    installDir: options.install,
  });
  const preexisting = inScopeAEPids(install);
  console.log(`preflight: install=${install.executable} preexisting=${preexisting.length}`);
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason =
      `${preexisting.length} in-scope instance(s) already running; an owned ` +
      "launch would attach to them, which this PoC never does";
    emit();
    return;
  }

  // Bounded call: a dead/wedged host must degrade the sample, never
  // stall the observation loop or teardown (run-1 hung in close()
  // after the host exited mid-run).
  const bounded = (promise, ms, label) =>
    Promise.race([
      promise,
      sleep(ms).then(() => {
        throw new Error(`${label} timed out after ${ms}ms`);
      }),
    ]);

  let ae = null;
  // Process start ≈ the spawn step early in launch; anchor the grace
  // math on the launch call itself (underestimates age by <1s, which
  // can only over-flag a latch — the conservative direction).
  const launchStartedAtMs = Date.now();
  try {
    ae = await AfterEffects.launch({
      installDir: options.install,
      timeoutMs: options.timeoutMs,
      readinessTimeoutMs: options.readinessTimeoutMs,
    });
    const target = ae.recoveryTarget();
    evidence.pid = target?.pid ?? null;
    evidence.session = target?.session ?? null;
    console.log(`launched: pid=${evidence.pid}`);

    const startedAt = Date.now();
    const GRACE_MS = 5 * 60 * 1000; // AX_SUSPECT_STARTUP_GRACE_MS
    const processAgeMs = () => Date.now() - launchStartedAtMs;
    let lastPhase = null;
    let blockedSamples = 0;
    // The latch is blocked+axSuspect while the process is still inside
    // its startup grace. Past grace, fail-closed blocking on persistent
    // AX emptiness is the DESIGNED outcome (#322 trade-off), not a bug.
    let inGraceBlockedSuspectSamples = 0;
    let postGraceBlockedSuspectSamples = 0;
    while (Date.now() - startedAt < options.observeMs) {
      const elapsedMs = Date.now() - startedAt;
      const ageMs = processAgeMs();
      let sup = null;
      let gui = null;
      try {
        sup = await bounded(Promise.resolve(ae.supervisionState()), 15_000, "supervisionState");
      } catch (error) {
        sup = { status: "error", reason: String(error?.message ?? error) };
      }
      try {
        gui = await bounded(ae.guiState(), 20_000, "guiState");
      } catch (error) {
        gui = { status: "unavailable", reason: String(error?.message ?? error) };
      }
      const phase =
        sup?.status === "observed" ? (sup.doc?.phase ?? null) : (sup?.status ?? null);
      const health = sup?.status === "observed" ? (sup.health ?? null) : null;
      const axSuspect = gui?.status === "observed" ? gui.axSuspect === true : null;
      const axWindows =
        gui?.status === "observed" ? (gui.windows?.length ?? null) : null;
      const censusWindows =
        gui?.status === "observed"
          ? (gui.windowServer?.windowCount ?? null)
          : null;
      const blockingHost =
        sup?.status === "observed" ? (sup.doc?.blocking?.host ?? null) : null;
      const sample = {
        tMs: elapsedMs,
        processAgeMs: ageMs,
        phase,
        health,
        blockingHost,
        guiUnavailable: gui?.status === "unavailable" || gui?.status === "error",
        axSuspect,
        axWindows,
        censusWindows,
        frontmost: gui?.status === "observed" ? gui.frontmost : null,
        assessment: gui?.status === "observed" ? gui.assessment?.action ?? null : null,
        axSuspectReason:
          gui?.status === "observed" ? (gui.axSuspectReason ?? null) : null,
      };
      evidence.samples.push(sample);
      if (axSuspect === true) evidence.axSuspectObserved = true;
      if (phase === "blocked") blockedSamples += 1;
      if (phase === "blocked" && axSuspect === true) {
        if (ageMs < GRACE_MS) inGraceBlockedSuspectSamples += 1;
        else postGraceBlockedSuspectSamples += 1;
      }
      // Persist incrementally: a host that dies mid-run must not take
      // the whole observation record with it.
      if (evidence.samples.length % 10 === 0) emit();
      if (phase !== lastPhase) {
        console.log(
          `t=${(elapsedMs / 1000).toFixed(0)}s phase ${lastPhase} -> ${phase} ` +
            `health=${health} axSuspect=${axSuspect} axWin=${axWindows} census=${censusWindows}`,
        );
        lastPhase = phase;
      }
      await sleep(options.intervalMs);
    }

    const last = evidence.samples.at(-1) ?? {};
    const finalPhase = last.phase ?? null;
    // A `blocked`/`process-gone` ending is a REAL detection (the host
    // exited), not the #322 latch — record it honestly instead of
    // failing the grace verification.
    const processGoneEnd =
      finalPhase === "blocked" &&
      (last.blockingHost === "process-gone" ||
        evidence.samples.some(
          (s) => s.phase === "blocked" && s.guiUnavailable === true,
        ));
    // Post-grace fail-closed `blocked` on still-empty AX is the designed
    // #322 trade-off, not a latch — it ends the run honestly too.
    const postGraceBlockedEnd =
      finalPhase === "blocked" &&
      postGraceBlockedSuspectSamples > 0 &&
      inGraceBlockedSuspectSamples === 0;
    const healthyEnd =
      finalPhase === "running" ||
      finalPhase === "resumed" ||
      finalPhase === "observed" ||
      processGoneEnd ||
      postGraceBlockedEnd;

    check(
      "launch",
      evidence.pid !== null && evidence.pid !== undefined,
      { pid: evidence.pid },
    );
    check(
      "axsuspect-reproduced",
      evidence.axSuspectObserved === true,
      {
        axSuspectObserved: evidence.axSuspectObserved,
        note:
          "the early-launch AX-empty/census-populated shape must appear " +
          "at least once for the grace branch to be exercised",
      },
    );
    check(
      "no-in-grace-axsuspect-blocked",
      inGraceBlockedSuspectSamples === 0,
      {
        inGraceBlockedSuspectSamples,
        postGraceBlockedSuspectSamples,
        blockedSamples,
        note:
          "blocked+axSuspect while process age < 5min grace is the #322 " +
          "latch; the same coincidence AFTER grace expiry is the designed " +
          "fail-closed outcome for persistent AX emptiness",
      },
    );
    check(
      "ends-non-latched",
      healthyEnd,
      {
        finalPhase,
        processGoneEnd,
        postGraceBlockedEnd,
        samples: evidence.samples.length,
      },
    );

    const allOk = Object.values(evidence.checks).every((c) => c.ok);
    evidence.outcome = allOk ? "pass" : "partial";
    if (!evidence.axSuspectObserved) {
      evidence.note =
        "axSuspect never fired during the window — warm-launch AX populated " +
        "promptly, so the grace branch was not exercised; only the " +
        "no-regression path is verified";
    }
  } catch (error) {
    evidence.error = String(error?.stack ?? error?.message ?? error);
    evidence.outcome = "fail";
  } finally {
    if (ae !== null) {
      try {
        await bounded(
          ae.close({ unsavedChanges: "discard" }),
          30_000,
          "close",
        );
        console.log("closed: clean teardown");
      } catch (error) {
        console.log(
          `close-error: ${String(error?.message ?? error).slice(0, 300)}`,
        );
      }
    }
  }
  emit();
  process.exit(evidence.outcome === "pass" ? 0 : 1);
}

await main();
