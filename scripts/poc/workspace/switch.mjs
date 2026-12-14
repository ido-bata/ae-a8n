#!/usr/bin/env node
/**
 * Issue #363/W1 real-host e2e: the PRODUCTION `ae.workspace()` path —
 * observe → listWorkspaces → switchTo via the cleared menu-invoke
 * vehicle (menu-ax AXPress under ウィンドウ > ワークスペース), with the
 * menu-checkmark postcondition — on owned AE 2027.
 *
 * Outcome is `pass` only when a real workspace switch flips the
 * checkmark and `activeAfter` resolves to the requested name; `partial`
 * when the host offers fewer than two persisted workspaces (nothing
 * honest to switch to) or a step degrades; `refused`/`failed` otherwise.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/workspace/switch.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/workspace-switch-509.json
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
  console.error(`poc-workspace-switch: ${message}`);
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
    schema: "a8n.poc-workspace-switch/v1",
    issues: [363, 509],
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 800)}`);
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

    const ws = ae.workspace();
    step("capabilities", ae.workspaceCapabilities ? ae.workspaceCapabilities() : null);

    // Observe + list: the ja menu path must resolve through the declared
    // candidates (DEFAULT_WORKSPACE_MENU_PATHS).
    const observation = await ws.observe();
    step("observe", {
      identity: observation.identity,
      menu: { available: observation.menu.available, reason: observation.menu.reason },
      xml: observation.xml.status,
      failures: observation.failures,
    });

    const entries = await ws.listWorkspaces();
    step("listWorkspaces", { entries });

    const activeName =
      observation.identity.status === "resolved"
        ? observation.identity.target.workspace.name
        : null;
    // Persisted entries are real workspaces; command items
    // (新規ワークスペース… etc.) are not in the XML store.
    const persisted = entries.filter((entry) => entry.persisted === true);
    const candidates = (persisted.length > 0 ? persisted : entries).filter(
      (entry) => entry.title !== activeName && entry.enabled !== false,
    );
    step("switch-candidates", { activeName, persisted: persisted.map((e) => e.title), candidates: candidates.map((e) => e.title) });

    if (candidates.length === 0) {
      evidence.outcome = "partial";
      evidence.reason =
        "fewer than two switchable workspace entries observed; nothing honest to switch to";
      emit();
      return;
    }

    // arrange must stay refused/unsupported (no drag vehicle).
    let arrangeError = null;
    try {
      await ws.arrange({
        panel: { title: "__nonexistent__" },
        destination: { kind: "float", frame: { x: 0, y: 0, width: 100, height: 100 } },
      });
    } catch (error) {
      arrangeError = `${error?.name ?? "Error"}: ${String(error?.message ?? error).slice(0, 200)}`;
    }
    step("arrange-gate", { error: arrangeError });

    const target1 = candidates[0].title;
    const t1 = Date.now();
    let switchResult = null;
    let switchError = null;
    try {
      switchResult = await ws.switchTo(target1);
    } catch (error) {
      switchError = `${error?.name ?? "Error"}: ${String(error?.message ?? error).slice(0, 300)}`;
    }
    step("switchTo", { name: target1, ms: Date.now() - t1, error: switchError });

    evidence.result = {
      activeBefore: activeName,
      entries: entries.map((e) => ({ title: e.title, check: e.check, persisted: e.persisted })),
      switchedTo: target1,
      switchError,
      checkConfirmed: switchResult?.checkConfirmed ?? null,
      activeAfter:
        switchResult?.activeAfter?.status === "resolved"
          ? switchResult.activeAfter.target.workspace.name
          : (switchResult?.activeAfter?.status ?? null),
      framesChanged: switchResult?.framesChanged ?? null,
      xmlChanged: switchResult?.xmlChanged ?? null,
      arrangeError,
    };
    evidence.outcome =
      switchResult !== null &&
      switchResult.checkConfirmed === true &&
      evidence.result.activeAfter === target1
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
