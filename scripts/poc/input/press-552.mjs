#!/usr/bin/env node
/**
 * Issue #552 residual real-host proof: the ADR-0010 pixel-press path
 * end-to-end — an AX-unserviceable host plus a frontmost auto-safe
 * dialog (`ui.alert`) must be dismissed by `pressKeyToPid`/`clickAtPid`
 * (CGEventPostToPid), never by an AX press that cannot exist.
 *
 * Reproduction strategy (measured on this host): a freshly launched
 * owned AE 2027 that is NEVER activated keeps its AX tree unserviceable
 * for minutes (axSuspect, WindowServer census still lists windows —
 * #322 runs 2/3). Firing `ui.alert` in that window gives exactly the
 * compound state the earlier comments could not produce organically:
 * AX-dead AND an auto-safe dialog.
 *
 * Flow:
 *   1. launch owned AE; do NOT run the frontmost/open activation dance;
 *   2. poll guiState until axSuspect === true (bounded);
 *   3. ae.showModalDialog(...) with a bounded call timeout — the driver
 *      runs its post-timeout recovery; AX press is impossible, so the
 *      outcome must come from the pixel-press path or an honest refuse;
 *   4. record which channel dismissed the dialog (recovery outcome +
 *      trace), then prove continuation with a fresh app.info call;
 *   5. teardown: bounded close, permitted force-terminate fallback.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/input/press-552.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/pixel-press-552.json
 */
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
const { AfterEffects, TERMINATE_PERMIT } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-pixel-press-552: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
    axWaitMs: 90_000,
    modalTimeoutMs: 45_000,
    pollMs: 3_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms")
      options.readinessTimeoutMs = Number(argv[++i]);
    else if (arg === "--ax-wait-ms") options.axWaitMs = Number(argv[++i]);
    else if (arg === "--modal-timeout-ms") options.modalTimeoutMs = Number(argv[++i]);
    else if (arg === "--poll-ms") options.pollMs = Number(argv[++i]);
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bounded = (promise, ms, label) =>
  Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`${label} timed out after ${ms}ms`);
    }),
  ]);

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-pixel-press-552/v1",
    issue: 552,
    adr: "docs/adr/0010-console-session-pixel-press.md",
    recordedAt: new Date().toISOString(),
    install: options.install,
    checks: {},
    events: [],
    outcome: "fail",
  };
  const event = (name, data) => {
    evidence.events.push({ name, at: new Date().toISOString(), ...data });
    console.log(`event ${name}: ${JSON.stringify(data).slice(0, 500)}`);
    emit();
  };
  const check = (name, ok, detail) => {
    evidence.checks[name] = { ok, detail };
    console.log(
      `check ${name}: ${ok ? "PASS" : "FAIL"} — ${JSON.stringify(detail).slice(0, 500)}`,
    );
  };
  const emit = () => {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  };

  const install = resolveInstall(process.platform, {
    installDir: options.install,
  });
  const preexisting = inScopeAEPids(install);
  console.log(`preflight: install=${install.executable} preexisting=${preexisting.length}`);
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason = `${preexisting.length} in-scope instance(s) already running`;
    emit();
    return;
  }

  const sessionRoot = join(
    mkdtempSync(join(tmpdir(), "ae-a8n-poc-552-")),
    "session",
  );
  mkdirSync(sessionRoot, { recursive: true });

  let ae = null;
  try {
    ae = await AfterEffects.launch({
      installDir: options.install,
      sessionRoot,
      timeoutMs: options.timeoutMs,
      readinessTimeoutMs: options.readinessTimeoutMs,
    });
    const target = ae.recoveryTarget();
    evidence.pid = target?.pid ?? null;
    console.log(`launched: pid=${evidence.pid} (no activation — AX may stay dead)`);
    check("launch", evidence.pid !== null && evidence.pid !== undefined, {
      pid: evidence.pid,
    });

    // Wait for the AX-unserviceable window — it is an EARLY-launch
    // phenomenon, so poll fast and fire the modal the moment it appears
    // (or at the deadline, whichever comes first).
    const axDeadline = Date.now() + options.axWaitMs;
    let axSuspectSeen = false;
    let lastGui = null;
    while (Date.now() < axDeadline) {
      try {
        lastGui = await bounded(ae.guiState(), 30_000, "guiState");
      } catch (error) {
        lastGui = { status: "error", reason: String(error?.message ?? error) };
      }
      if (lastGui?.status === "observed" && lastGui.axSuspect === true) {
        axSuspectSeen = true;
        break;
      }
      event("ax-poll", {
        axSuspect: lastGui?.status === "observed" ? lastGui.axSuspect : null,
        axWindows: lastGui?.status === "observed" ? lastGui.windows?.length : null,
        census: lastGui?.status === "observed" ? lastGui.windowServer?.windowCount : null,
      });
      await sleep(options.pollMs);
    }
    evidence.axSuspectAtModal = axSuspectSeen;
    check(
      "ax-unserviceable-window",
      axSuspectSeen,
      {
        axSuspectSeen,
        lastGui:
          lastGui?.status === "observed"
            ? {
                axSuspect: lastGui.axSuspect,
                axWindows: lastGui.windows?.length ?? null,
                census: lastGui.windowServer?.windowCount ?? null,
                axSuspectReason: lastGui.axSuspectReason ?? null,
              }
            : lastGui,
      },
    );

    // Fire the auto-safe dialog. The call will block until dismissed or
    // time out; recovery runs on the timeout path.
    const modalPromise = ae
      .showModalDialog("poc-552 pixel press probe — dismiss me", {
        timeoutMs: options.modalTimeoutMs,
      })
      .then((r) => ({ ok: true, result: r }))
      .catch((e) => ({
        ok: false,
        error: String(e?.message ?? e).slice(0, 600),
        code: e?.code ?? null,
        outcome: e?.outcome ?? null,
      }));
    event("modal-fired", { timeoutMs: options.modalTimeoutMs });

    // Watch supervision + guiState while recovery works.
    const watchDeadline = Date.now() + options.modalTimeoutMs + 90_000;
    const phaseLog = [];
    let lastPhase = null;
    while (Date.now() < watchDeadline) {
      let sup = null;
      try {
        sup = ae.supervisionState();
      } catch {
        sup = null;
      }
      const phase =
        sup?.status === "observed" ? (sup.doc?.phase ?? null) : (sup?.status ?? null);
      if (phase !== lastPhase) {
        phaseLog.push({ at: Date.now(), phase });
        event("phase", { phase });
        lastPhase = phase;
      }
      // Stop early once the modal promise settled AND phase is calm.
      const settled = await Promise.race([modalPromise.then(() => true), sleep(500).then(() => false)]);
      if (settled && (phase === "running" || phase === "resumed" || phase === "blocked")) {
        // give one more beat for trace flush, then stop
        await sleep(options.pollMs * 2);
        break;
      }
      await sleep(options.pollMs);
    }
    evidence.phaseLog = phaseLog;

    const modalResult = await bounded(modalPromise, 30_000, "modal-drain");
    evidence.modalResult = modalResult;
    console.log(`modal result: ${JSON.stringify(modalResult).slice(0, 600)}`);

    // Which channel dismissed it? The recovery outcome and the trace
    // carry the evidence; the modal call resolving at all means the
    // dialog is gone (ui.alert returns after OK).
    const dismissed = modalResult.ok === true;
    check("modal-dismissed", dismissed, {
      ok: modalResult.ok,
      error: modalResult.error ?? null,
      code: modalResult.code ?? null,
    });

    // Continuation proof: a fresh channel call must answer.
    let continuation = null;
    try {
      const v = await bounded(ae.version(), 30_000, "version");
      continuation = { ok: true, version: v ?? null };
    } catch (error) {
      continuation = { ok: false, error: String(error?.message ?? error).slice(0, 300) };
    }
    evidence.continuation = continuation;
    check("continuation", continuation.ok === true, continuation);

    // Pixel-press attribution: scan the session trace for the pixel
    // verbs — the honest channel record.
    let tracePixel = null;
    try {
      const { readFileSync, existsSync } = await import("node:fs");
      const tracePath = join(sessionRoot, "trace.jsonl");
      if (existsSync(tracePath)) {
        const lines = readFileSync(tracePath, "utf-8").split("\n").filter(Boolean);
        const hits = lines
          .map((l) => {
            try { return JSON.parse(l); } catch { return null; }
          })
          .filter((r) => r && /pixel|PostToPid|pressKey|clickAtPid|recovery/i.test(JSON.stringify(r)));
        tracePixel = hits.slice(-10);
      }
    } catch {
      tracePixel = null;
    }
    evidence.tracePixelHits = tracePixel;

    const allOk = Object.values(evidence.checks).every((c) => c.ok);
    evidence.outcome = allOk ? "pass" : "partial";
    if (!axSuspectSeen) {
      evidence.note =
        "AX stayed serviceable — the AX press path (not pixel press) may " +
        "have dismissed the dialog; check tracePixelHits for the channel";
    }
  } catch (error) {
    evidence.error = String(error?.stack ?? error?.message ?? error);
    evidence.outcome = "fail";
  } finally {
    if (ae !== null) {
      try {
        await bounded(ae.close({ unsavedChanges: "discard" }), 20_000, "close");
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
            40_000,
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
