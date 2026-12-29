/**
 * Shared debug-route admission for isolated-session scripts (#641 D04).
 *
 * The authoritative admission logic lives in TypeScript
 * (`src/admission/`, compiled to `dist/admission/`). These `.mjs`
 * orchestrators cannot import `src/` directly, so this module is the
 * single bridge: it loads the built gate and fails closed.
 *
 * Fail-closed rule: if `dist/` is missing or stale, admission refuses
 * every route — an operator script must never launch a real-host path
 * on an unverifiable gate. `npm run build` is the remedy.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Dynamic `import()` of an absolute path only works on POSIX — on
// Windows the path parses as a `d:` URL scheme. Route every dist
// import through a file:// URL so the fail-closed gate refuses (or
// admits) identically on every host.
const importDist = (path) => import(pathToFileURL(path).href);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATE_MODULE = join(REPO_ROOT, "dist", "admission", "gate.js");

async function loadGate(routeId) {
  if (!existsSync(GATE_MODULE)) {
    throw new Error(
      `debug admission gate unavailable (dist/admission/gate.js missing) — ` +
        `run \`npm run build\`; refusing route "${routeId}" (fail-closed)`,
    );
  }
  return importDist(GATE_MODULE);
}

export async function connectMacHost(routeId) {
  const { refuseUncontainedMacHost } = await loadGate(routeId);
  if (typeof refuseUncontainedMacHost !== "function") {
    throw new Error("debug admission gate is missing the macOS policy; refusing (fail-closed)");
  }
  return refuseUncontainedMacHost(routeId);
}

/**
 * Admit `routeId` for `owner` (default the ae-a8n repo scope) through
 * the bundled route record. Returns the admitted route + containment
 * assessment. Throws when the route is unqualified, unknown, mismatched
 * or the gate itself is unavailable — callers let the error propagate
 * so the script exits non-zero before any real-host work starts.
 *
 * @param {object} options
 * @param {string} options.routeId route record id from .config/debug-routes.json
 * @param {string} [options.owner]
 * @param {string} [options.backendVersion] installed backend version, when bound
 */
export async function admitRouteOrBlock({ routeId, owner = "ae-a8n", backendVersion }) {
  const { RouteGate } = await loadGate(routeId);
  const gate = RouteGate.bundled();
  return gate.admit(routeId, owner, backendVersion);
}

/**
 * Arm the in-process deadline enforcer for an admitted route. NOTE:
 * this enforcer lives inside the calling process — it cannot survive
 * controller death and is NOT sufficient alone for real-host attempts;
 * pair it with `spawnIndependentWatchdog` or refuse. The caller owns
 * `terminate` (owned-population kill) and `residual`
 * (zero-membership probe); target code must never reach either.
 * See src/admission/enforcer.ts for the contract.
 */
export async function armDeadlineEnforcer(effects) {
  if (!existsSync(GATE_MODULE)) {
    throw new Error(
      "debug admission enforcer unavailable (dist/admission/gate.js missing) — " +
        "run `npm run build`; refusing (fail-closed)",
    );
  }
  const { DeadlineEnforcer } = await importDist(join(REPO_ROOT, "dist", "admission", "enforcer.js"));
  return new DeadlineEnforcer(effects);
}

const WATCHDOG_MODULE = join(REPO_ROOT, "dist", "admission", "watchdog.js");

/**
 * Spawn the independent deadline watchdog (#636) — a detached process
 * that owns T/D even if this orchestrator dies. This is the enforcer a
 * qualified route requires; the in-process `armDeadlineEnforcer` above
 * cannot survive controller death and must not be used as the sole
 * deadline mechanism for real-host attempts.
 *
 * @param {object} options see src/admission/watchdog.ts `spawnDeadlineWatchdog`
 */
export async function spawnIndependentWatchdog(options) {
  if (!existsSync(WATCHDOG_MODULE)) {
    throw new Error(
      "debug admission watchdog unavailable (dist/admission/watchdog.js missing) — " +
        "run `npm run build`; refusing (fail-closed)",
    );
  }
  const { spawnDeadlineWatchdog } = await importDist(WATCHDOG_MODULE);
  return spawnDeadlineWatchdog({ ...options, dir: options.dir ?? join(REPO_ROOT, ".tmp", "admission") });
}

/** Read the watchdog verdict, waiting up to `timeoutMs`. Null = absent verdict = "unknown", never a pass. */
export async function readIndependentVerdict(watchdog, timeoutMs) {
  if (!existsSync(WATCHDOG_MODULE)) {
    throw new Error(
      "debug admission watchdog unavailable (dist/admission/watchdog.js missing) — " +
        "run `npm run build`; refusing (fail-closed)",
    );
  }
  const { readWatchdogVerdict } = await importDist(WATCHDOG_MODULE);
  return readWatchdogVerdict(watchdog, timeoutMs);
}

const JOBWATCHDOG_MODULE = join(REPO_ROOT, "dist", "admission", "jobwatchdog.js");

/** Fixed headless workload only; not a route admission or AE launcher. */
export async function runWin32SyntheticJob(...args) {
  if (args.length) throw new Error("BLOCKED: no synthetic job options allowed");
  if (!existsSync(JOBWATCHDOG_MODULE)) {
    throw new Error(
      "debug admission job watchdog unavailable (dist/admission/jobwatchdog.js missing) — " +
        "run `npm run build`; refusing (fail-closed)",
    );
  }
  const { runWin32SyntheticJob: run } = await importDist(JOBWATCHDOG_MODULE);
  return run();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3 || process.argv[2] !== "--win32-synthetic") {
    throw new Error("BLOCKED: expected node scripts/admission.mjs --win32-synthetic");
  }
  console.log(JSON.stringify(await runWin32SyntheticJob()));
}
