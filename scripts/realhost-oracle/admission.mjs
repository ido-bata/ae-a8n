/**
 * U4 oracle admission gate (#682 O-b).
 *
 * Target selection is not execution authority. Only a connected target
 * manager can grant and enforce a U4 execution lease.
 */

import { admitRouteOrBlock } from "../admission.mjs";

export const ORACLE_ADMIT_ENV = "AE_A8N_ORACLE_ADMIT";

/**
 * The debug-route record this lane is measured under. The route stays
 * `unqualified` until the #636 execution boundary (dedicated unit,
 * independent enforcer, closure proof) exists — see
 * `.config/debug-routes.json`.
 */
export const ORACLE_ROUTE_ID = "realhost-oracle-u4";

export class OracleAdmissionError extends Error {
  constructor(message) {
    super(message);
    this.name = "OracleAdmissionError";
  }
}

/** Authorized app paths declared by the environment, normalized. */
export function authorizedTargets(env = process.env) {
  const raw = env[ORACLE_ADMIT_ENV];
  if (raw === undefined) return [];
  return raw
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Throws `OracleAdmissionError` unless `appPath` is explicitly listed
 * in `AE_A8N_ORACLE_ADMIT`. Returns the admission record the caller
 * embeds in its report. Pure aside from reading `env` — no launch, no
 * Apple Event, no filesystem probe of the target.
 */
export function assertOracleAdmission({ appPath, env = process.env }) {
  if (typeof appPath !== "string" || appPath.length === 0) {
    throw new OracleAdmissionError("oracle admission: appPath is required");
  }
  const targets = authorizedTargets(env);
  if (targets.length === 0) {
    throw new OracleAdmissionError(
      `oracle admission refused: ${ORACLE_ADMIT_ENV} is not set; ` +
        "an explicit per-target authorization is required before any AE launch or Apple Event",
    );
  }
  if (!targets.includes(appPath)) {
    throw new OracleAdmissionError(
      `oracle admission refused: ${appPath} is not an authorized oracle target ` +
        `(${ORACLE_ADMIT_ENV} lists ${targets.length} target(s))`,
    );
  }
  return { channel: "env", env: ORACLE_ADMIT_ENV, appPath };
}

export async function connectOracleTarget() {
  try {
    await admitRouteOrBlock({ routeId: ORACLE_ROUTE_ID });
  } catch (error) {
    throw new OracleAdmissionError(
      `oracle qualification refused: route "${ORACLE_ROUTE_ID}" is not admitted ` +
        `(${error instanceof Error ? error.message : String(error)}); ` +
        `${ORACLE_ADMIT_ENV} selects a target but cannot qualify a run`,
    );
  }
  throw new OracleAdmissionError("oracle qualification refused: target manager not connected");
}
