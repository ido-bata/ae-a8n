import { describe, expect, it } from "vitest";
import {
  ORACLE_ADMIT_ENV,
  OracleAdmissionError,
  assertOracleAdmission,
  authorizedTargets,
} from "../../scripts/realhost-oracle/admission.mjs";

const APP = "/verify/Adobe After Effects 2027.app";
const OTHER = "/other/Adobe After Effects 2027.app";

describe("authorizedTargets", () => {
  it("is empty when the env var is unset or blank", () => {
    expect(authorizedTargets({})).toEqual([]);
    expect(authorizedTargets({ [ORACLE_ADMIT_ENV]: "  \n , " })).toEqual([]);
  });

  it("splits newline- and comma-separated entries and trims", () => {
    expect(
      authorizedTargets({ [ORACLE_ADMIT_ENV]: ` ${APP} ,\n${OTHER} ` }),
    ).toEqual([APP, OTHER]);
  });
});

describe("assertOracleAdmission", () => {
  it("refuses when no authorization is declared (no launch, no Apple Event)", () => {
    expect(() => assertOracleAdmission({ appPath: APP, env: {} })).toThrow(
      OracleAdmissionError,
    );
  });

  it("refuses a target that is not the authorized one (対象不一致)", () => {
    expect(() =>
      assertOracleAdmission({ appPath: OTHER, env: { [ORACLE_ADMIT_ENV]: APP } }),
    ).toThrow(/not an authorized oracle target/);
  });

  it("refuses an empty appPath", () => {
    expect(() =>
      assertOracleAdmission({ appPath: "", env: { [ORACLE_ADMIT_ENV]: APP } }),
    ).toThrow(OracleAdmissionError);
  });

  it("admits only the exact authorized target", () => {
    const record = assertOracleAdmission({
      appPath: APP,
      env: { [ORACLE_ADMIT_ENV]: `${OTHER}\n${APP}` },
    });
    expect(record).toEqual({ channel: "env", env: ORACLE_ADMIT_ENV, appPath: APP });
    expect(() =>
      assertOracleAdmission({ appPath: "/third/AE.app", env: { [ORACLE_ADMIT_ENV]: `${OTHER}\n${APP}` } }),
    ).toThrow(OracleAdmissionError);
  });
});
