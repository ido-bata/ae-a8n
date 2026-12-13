#!/usr/bin/env node
/**
 * Issue #598 real-host verification: read-only GUI observation on an
 * attach session.
 *
 * Before this change `ae.guiState()` on an `AfterEffects.attach` session
 * always returned `status:"unavailable"` — `recoveryTarget()` is
 * owned-only by design. This PoC proves the new `observationTarget()`
 * path end to end on a real host:
 *
 *   1. owned AE 2027 launched with the #462 modal-injection extension;
 *   2. `AfterEffects.attach` opens a second, attach-only session to it;
 *   3. `attached.recoveryTarget()` stays null while
 *      `attached.observationTarget()` names the same pid — mutation
 *      authority is NOT conferred;
 *   4. `attached.guiState()` reports `observed` windows (was
 *      `unavailable` before);
 *   5. with the ScriptUI modal up, `attached.guiState()` sees the
 *      blocking window — the exact signal ae-devtools#454 needs.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/session/gui-attach.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/attach-gui-state-598.json
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distCli = resolve(root, "dist", "cli.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");
const extensionPath = resolve(here, "..", "..", "fixtures", "poc-462-modal-extension.mjs");

const api = await import(distIndex);
const { AfterEffects, TERMINATE_PERMIT } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-attach-gui-state-598: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { install: undefined, out: undefined, timeoutMs: 240_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else fail(`unknown argument: ${arg}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function inScopeAEPids(install) {
  try {
    return psProcesses()
      .filter((p) => p.executable === install.executable)
      .map((p) => p.pid);
  } catch {
    return [];
  }
}

const options = parseArgs(process.argv.slice(2));
const outPath = resolve(options.out);
const evidence = {
  schema: "a8n.poc-attach-gui-state-598/v1",
  at: new Date().toISOString(),
  checks: {},
  polls: [],
  outcome: "fail",
};
const check = (name, ok, detail) => {
  evidence.checks[name] = { ok, detail };
  console.log(`check ${name}: ${ok ? "PASS" : "FAIL"} — ${JSON.stringify(detail).slice(0, 400)}`);
};
const emit = () => {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`evidence written: ${outPath}`);
};

const install = resolveInstall(process.platform, { installDir: options.install });
const preexisting = inScopeAEPids(install);
console.log(`preflight: install=${install.executable} preexisting=${preexisting.length}`);
if (preexisting.length > 0) {
  evidence.outcome = "refused";
  evidence.reason = `${preexisting.length} in-scope instance(s) already running`;
  emit();
  process.exit(1);
}

const workdir = mkdtempSync(join(tmpdir(), "ae-a8n-poc-598-"));
const hostScript = join(workdir, "a8n-poc-598-host.jsx");
execFileSync(
  process.execPath,
  [distCli, "extension", "build", "--extension", extensionPath, "--out", hostScript],
  { stdio: "pipe" },
);
const sessionRoot = join(workdir, "session");
const attachRoot = join(workdir, "attach-session");
mkdirSync(sessionRoot, { recursive: true });
mkdirSync(attachRoot, { recursive: true });

let ae = null;
let attached = null;
try {
  ae = await AfterEffects.launch({
    installDir: options.install,
    hostScript,
    sessionRoot,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.timeoutMs,
  });
  const ownedTarget = ae.recoveryTarget();
  evidence.ownedPid = ownedTarget?.pid ?? null;
  check("launch-owned", evidence.ownedPid !== null, { pid: evidence.ownedPid });

  // Attach a second, attach-only session while the host is responsive —
  // the attach probe must answer before the modal wedges the script
  // engine.
  attached = await AfterEffects.attach({
    installDir: options.install,
    sessionRoot: attachRoot,
  });
  evidence.attachedOwnership = attached.ownership();
  check(
    "attach-ownership",
    attached.ownership().kind === "attached",
    attached.ownership(),
  );

  const obs = attached.observationTarget();
  const rec = attached.recoveryTarget();
  evidence.observationTarget = obs === null ? null : { pid: obs.pid };
  evidence.recoveryTarget = rec === null ? null : { pid: rec.pid };
  check(
    "observation-target-attested",
    obs !== null && obs.pid === evidence.ownedPid,
    { observation: evidence.observationTarget, ownedPid: evidence.ownedPid },
  );
  check(
    "recovery-target-still-null",
    rec === null,
    "attach must never gain mutation/recovery authority",
  );

  // Baseline observation BEFORE the modal: was `unavailable` pre-#598.
  const before = await bounded(attached.guiState(), 60_000, "guiState-before");
  evidence.guiStateBefore = summarize(before);
  check(
    "guiState-observed-before-modal",
    before.status === "observed" && (before.windows?.length ?? 0) > 0,
    { status: before.status, windows: before.windows?.length ?? null },
  );

  // Raise the ScriptUI modal on the owned session (fire-and-forget: the
  // call blocks AE's script engine until the dialog is dismissed).
  const modalCall = ae
    .call("poc.modal", {}, { timeoutMs: 5_000 })
    .then((r) => ({ ok: true, result: r }))
    .catch((e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 300) }));
  await sleep(4_000);

  // The money shot: the ATTACHED session sees the blocking window even
  // though the host's script engine is wedged by the modal.
  const during = await bounded(attached.guiState(), 60_000, "guiState-during");
  evidence.guiStateDuring = summarize(during);
  const blocking =
    during.status === "observed"
      ? (during.windows ?? []).filter((w) => w.blocking === true)
      : [];
  check(
    "guiState-sees-blocking-modal",
    blocking.length > 0,
    {
      status: during.status,
      blocking: blocking.map((w) => ({ title: w.title ?? null, role: w.role ?? null })),
      windowCount: during.windows?.length ?? null,
    },
  );

  await bounded(modalCall, 10_000, "modalCall-drain").catch(() => {});

  const allOk = Object.values(evidence.checks).every((c) => c.ok);
  evidence.outcome = allOk ? "pass" : "partial";
} catch (error) {
  evidence.error = String(error?.stack ?? error?.message ?? error);
  evidence.outcome = "fail";
} finally {
  if (attached !== null) {
    try {
      await bounded(attached.close(), 15_000, "attached-close");
      console.log("attached: closed");
    } catch (e) {
      console.log(`attached-close-error: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
  if (ae !== null) {
    try {
      await bounded(ae.close({ unsavedChanges: "discard" }), 20_000, "close");
      console.log("closed: clean teardown");
    } catch (error) {
      console.log(`close-error (expected under modal): ${String(error?.message ?? error).slice(0, 200)}`);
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

function summarize(report) {
  if (report === null || typeof report !== "object") return report;
  return {
    status: report.status ?? null,
    reason: report.reason ?? null,
    windowCount: Array.isArray(report.windows) ? report.windows.length : null,
    blockingCount: Array.isArray(report.windows)
      ? report.windows.filter((w) => w.blocking === true).length
      : null,
    windows: Array.isArray(report.windows)
      ? report.windows.map((w) => ({
          title: w.title ?? null,
          role: w.role ?? null,
          blocking: w.blocking === true,
        }))
      : null,
  };
}
