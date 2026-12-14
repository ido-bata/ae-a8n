#!/usr/bin/env node
/**
 * Real-host PoC for #510 request-ledger durability: an `unknown`
 * execution record seeded in a session root must still hold GUI
 * mutations after the owning process exits and a NEW launch reopens
 * the same session root — the ledger is durable across restarts, not
 * just within one process lifetime.
 *
 *   node scripts/poc/ops/ledger-durable.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-2026-12-01/ledger-durable.json
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  schema: "a8n.poc-ledger-durable/v1",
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
const inScope = () =>
  psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
step("preflight", { install: install.executable, preexisting: inScope() });
if (inScope().length > 0) {
  evidence.outcome = "refused";
  emit();
  process.exit(0);
}

const sessionRoot = mkdtempSync(join(tmpdir(), "ae-a8n-durable-"));
const unknownRecord = {
  id: "req-poc-durable-1",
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

const launchOpts = {
  installDir: options.install,
  sessionRoot,
  timeoutMs: 300_000,
  readinessTimeoutMs: 240_000,
};

async function tryMove(ae) {
  const ops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
  try {
    const state = await ops.state();
    const frame = state.window?.frame;
    await ops.move({ x: (frame?.x ?? 0) + 30, y: (frame?.y ?? 0) + 30 });
    return { moved: true };
  } catch (error) {
    return {
      moved: false,
      name: error?.name ?? null,
      code: error?.code ?? null,
      message: String(error?.message ?? error).slice(0, 300),
    };
  }
}

const results = {};
// Generation 1: hold applies, then the process exits with the record
// still `unknown` (never acknowledged, never settled).
let ae = await AfterEffects.launch(launchOpts);
step("launch-1", { pid: ae.recoveryTarget()?.pid ?? null });
results.generation1 = await tryMove(ae);
await ae.close();
step("close-1", { closed: true });

// Generation 2: same session root, new process. The durable record must
// still hold — epoch rollover must not launder an unproven outcome.
ae = await AfterEffects.launch(launchOpts);
step("launch-2", { pid: ae.recoveryTarget()?.pid ?? null });
results.generation2 = await tryMove(ae);

// And the on-disk record is still `unknown` — inspectable by a third
// reader, not just this process's memory.
const doc = JSON.parse(readFileSync(join(sessionRoot, "execution.json"), "utf-8"));
results.diskRecord = doc.requests.find((r) => r.id === unknownRecord.id) ?? null;

// Release and confirm the hold lifts in this generation too.
try {
  results.ack = { transitioned: ae.acknowledgeUnknown(unknownRecord.id, "reconciled") };
  results.afterAck = await tryMove(ae);
} catch (error) {
  results.ack = { error: String(error?.message ?? error).slice(0, 300) };
}
try {
  await ae.close();
  step("close-2", { closed: true });
} catch (error) {
  step("close-2", { closed: false, error: String(error?.message ?? error).slice(0, 200) });
}
step("postflight", { remaining: inScope() });
evidence.remainingInstances = inScope();
step("results", results);

evidence.outcome =
  results.generation1?.moved === false &&
  results.generation2?.moved === false &&
  results.diskRecord?.state === "unknown" &&
  results.ack?.transitioned === true &&
  results.afterAck?.moved === true &&
  evidence.remainingInstances.length === 0
    ? "pass"
    : "fail";
emit();
