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
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATE_MODULE = join(REPO_ROOT, "dist", "admission", "gate.js");

/**
 * Admit `routeId` for `owner` (default the ae-a8n repo scope) through
 * the bundled route record. Returns the admitted route + containment
 * assessment. Throws when the route is unqualified, unknown, mismatched
 * or the gate itself is unavailable — callers let the error propagate
 * so the script exits non-zero before any real-host work starts.
 *
 * @param {object} options
 * @param {string} options.routeId route record id from debug-routes.json
 * @param {string} [options.owner]
 * @param {string} [options.backendVersion] installed backend version, when bound
 */
export async function admitRouteOrBlock({ routeId, owner = "ae-a8n", backendVersion }) {
  if (!existsSync(GATE_MODULE)) {
    throw new Error(
      `debug admission gate unavailable (dist/admission/gate.js missing) — ` +
        `run \`npm run build\`; refusing route "${routeId}" (fail-closed)`,
    );
  }
  const { RouteGate } = await import(GATE_MODULE);
  const gate = RouteGate.bundled();
  return gate.admit(routeId, owner, backendVersion);
}

/**
 * Arm the independent deadline enforcer for an admitted route. The
 * caller owns `terminate` (owned-population kill) and `residual`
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
  const { DeadlineEnforcer } = await import(join(REPO_ROOT, "dist", "admission", "enforcer.js"));
  return new DeadlineEnforcer(effects);
}
