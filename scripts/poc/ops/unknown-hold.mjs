#!/usr/bin/env node
/**
 * Real-host PoC for #510 UNKNOWN-hold on the GUI lanes: seed the
 * session's execution store with an `unknown` request, then prove the
 * public GUI mutation path refuses while reads still work, and that
 * `ae.acknowledgeUnknown` releases the hold.
 *
 *   node scripts/poc/ops/unknown-hold.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-2026-12-01/unknown-hold.json
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const { AfterEffects } = await import(resolve(root, "dist", "index.js"));
const { psProcesses } = await import(
  resolve(root, "dist", "driver", "hosts", "host-processes.js")
);

function parseArgs(argv) {
  const o = { install: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--install") o.install = argv[++i];
    else if (argv[i] === "--out") o.out = argv[++i];
    else {
      console.error(`unknown argument "${argv[i]}"`);
      process.exit(2);
    }
  }
  if (!o.install || !o.out) {
    console.error("--install and --out are required");
    process.exit(2);
  }
  return o;
}

const options = parseArgs(process.argv.slice(2));
const evidence = {
  schema: "a8n.poc-unknown-hold/v1",
  issue: 510,
  recordedAt: new Date().toISOString(),
  steps: [],
  outcome: "fail",
};
const step = (name, data) => {
  evidence.steps.push({ name, at: new Date().toISOString(), ...data });
};
const emit = () => {
  const text = JSON.stringify(evidence, null, 2);
  writeFileSync(options.out, `${text}\n`, "utf-8");
  console.log(text);
};

const { resolveInstall } = await import(
  resolve(root, "dist", "driver", "hosts", "install-path.js")
);
const install = resolveInstall(process.platform, { installDir: options.install });
const preexisting = psProcesses()
  .filter((p) => p.executable === install.executable)
  .map((p) => p.pid);
step("preflight", { install: install.executable, preexisting });
if (preexisting.length > 0) {
  evidence.outcome = "refused";
  emit();
  process.exit(0);
}

// Seed the session's execution store with one `unknown` request BEFORE
// launch — the store loads it at open and the record survives because
// `unknown` is never silently settled.
const sessionRoot = mkdtempSync(join(tmpdir(), "ae-a8n-hold-"));
const unknownRecord = {
  id: "req-poc-unknown-1",
  method: "comp.setEnabled",
  transport: "extendscript",
  effectClass: "mutating",
  effectScope: "session",
  state: "unknown",
  since: new Date().toISOString(),
  settledAt: null,
  outcome: null,
};
writeFileSync(
  join(sessionRoot, "execution.json"),
  JSON.stringify(
    {
      schemaVersion: "ae-a8n.execution/v1",
      epoch: null,
      revision: 0,
      fencingToken: null,
      requests: [unknownRecord],
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
  "utf-8",
);
step("seed", { sessionRoot, record: unknownRecord.id });

const ae = await AfterEffects.launch({
  installDir: options.install,
  sessionRoot,
  timeoutMs: 300_000,
  readinessTimeoutMs: 240_000,
});
step("launch", { pid: ae.recoveryTarget()?.pid ?? null, sessionRoot });

const results = {};
try {
  const ops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });

  // 1. Observe stays possible while the hold stands (reconcile reads).
  try {
    const state = await ops.state();
    results.observe = { ok: true, attribution: state.attribution };
  } catch (error) {
    results.observe = {
      ok: false,
      name: error?.name ?? null,
      message: String(error?.message ?? error).slice(0, 300),
    };
  }

  // 2. A GUI mutation must refuse with the UNKNOWN-hold error.
  try {
    const before = await ops.state();
    const frame = before.window?.frame;
    await ops.move({ x: (frame?.x ?? 0) + 40, y: (frame?.y ?? 0) + 40 });
    results.mutationHeld = { refused: false };
  } catch (error) {
    results.mutationHeld = {
      refused: true,
      name: error?.name ?? null,
      code: error?.code ?? null,
      message: String(error?.message ?? error).slice(0, 400),
    };
  }

  // 3. The window did not move (no blind side effect).
  try {
    const after = await ops.state();
    results.frameAfterRefusal = after.window?.frame ?? null;
  } catch (error) {
    results.frameAfterRefusal = { error: String(error?.message ?? error).slice(0, 200) };
  }

  // 4. Acknowledge releases the hold; the same mutation then runs.
  try {
    const ack = ae.acknowledgeUnknown(unknownRecord.id, "reconciled");
    results.acknowledge = { transitioned: ack };
  } catch (error) {
    results.acknowledge = {
      transitioned: null,
      error: String(error?.message ?? error).slice(0, 300),
    };
  }
  try {
    const state = await ops.state();
    const frame = state.window?.frame;
    const moved = await ops.move({ x: (frame?.x ?? 0) + 40, y: (frame?.y ?? 0) + 40 });
    results.mutationAfterAck = { verdict: moved?.verdict ?? "returned" };
    // Restore position.
    await ops.move({ x: frame?.x ?? 0, y: frame?.y ?? 0 });
  } catch (error) {
    results.mutationAfterAck = {
      verdict: null,
      error: String(error?.message ?? error).slice(0, 300),
    };
  }
} finally {
  try {
    await ae.close();
    step("close", { closed: true });
  } catch (error) {
    step("close", { closed: false, error: String(error?.message ?? error).slice(0, 300) });
  }
  const remaining = psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
  step("postflight", { remaining });
  evidence.remainingInstances = remaining;
}

step("results", results);
evidence.outcome =
  results.observe?.ok === true &&
  results.mutationHeld?.refused === true &&
  /unknown|hold/i.test(results.mutationHeld?.name ?? results.mutationHeld?.message ?? "") &&
  results.acknowledge?.transitioned === true &&
  results.mutationAfterAck?.verdict === "performed"
    ? "pass"
    : "fail";
emit();
