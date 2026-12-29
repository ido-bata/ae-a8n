export declare const ORACLE_ADMIT_ENV: string;

export declare const ORACLE_ROUTE_ID: string;

export declare class OracleAdmissionError extends Error {}

export declare function authorizedTargets(
  env?: NodeJS.ProcessEnv,
): string[];

export declare function assertOracleAdmission(options: {
  appPath: string;
  env?: NodeJS.ProcessEnv;
}): { channel: "env"; env: string; appPath: string };

export declare function assertOracleQualification(): Promise<void>;
