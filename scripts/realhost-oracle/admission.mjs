/**
 * U4 oracle admission gate (#682 O-b).
 *
 * Every real-host entry point — `AfterEffects.launch` inside the
 * scenario and every `runProbe` Apple Event — must refuse BEFORE any
 * launch or Apple Event send when the run is unqualified, the target
 * mismatches, or no explicit authorization exists. Authorization is
 * the `AE_A8N_ORACLE_ADMIT` environment variable: a newline- or
 * comma-separated list of authorized `.app` bundle paths. Binding the
 * grant to the exact app path means an authorization issued for one
 * target cannot be replayed against another (対象不一致 → refuse).
 *
 * This gate records intent, not qualification: it does not certify
 * the dedicated execution unit (#636). It exists so that an
 * uncertified, mismatched, or unauthorized run stops before touching
 * a real After Effects.
 */

export const ORACLE_ADMIT_ENV = "AE_A8N_ORACLE_ADMIT";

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
