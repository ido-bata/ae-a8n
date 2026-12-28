import { describe, expect, it } from "vitest";
import { executionCoverage, type ExecutionScope, type QualificationRecord } from "../../src/index.js";
import { matchesQualification } from "../../src/admission/qualification.js";

const plans = {
  normal: ["deploy", "launch", "verify-loaded", "begin", "fixture", "capture", "panel-input",
    "scroll", "resize", "timeline", "dom", "undo", "end", "stop", "restore"],
  e2e: ["deploy", "launch", "verify-ready", "begin", "fixture", "protocol-input", "dom",
    "key_os", "end", "stop", "restore", "protocol-files"],
};

describe.each(["normal", "e2e"] as const)("Starter %s preflight", scenario => {
  const scope: ExecutionScope = {
    executorSha256: "a".repeat(64), artifactSha256: "b".repeat(64), platform: "darwin",
    hostBuild: "test-build", transport: "panel", target: "test-seat", generation: "g1",
    scenario, operations: plans[scenario], terminateMs: 2000, clearMs: 5000,
  };
  const record: QualificationRecord = {
    schema: "ae-a8n.execution-qualification/v1", scope, validFromMs: 10, expiresMs: 20,
    evidenceSha256: "c".repeat(64), recovery: {
      terminationRequestMs: 1999, independentClosureMs: 4900, residual: "zero",
      protectedUnchanged: true, subsequentJob: "passed",
    },
  };

  it("never treats a caller record or a successful scope comparison as approval", () => {
    expect(matchesQualification(scope, record, 10)).toBe(true);
    const claim = { ...scope, record, qualified: true };
    expect(executionCoverage(claim)).toEqual({ status: "unverified", reason: "no-applicable-evidence" });
    expect(executionCoverage({ ...scope, operations: [] })).toMatchObject({ reason: "invalid-scope" });
  });

  it("requires the exact operation plan, target generation, transport, versions and deadlines", () => {
    for (const change of [
      { platform: "win32" as const }, { hostBuild: "other" }, { transport: "script" },
      { target: "elsewhere" }, { generation: "g2" }, { executorSha256: "e".repeat(64) },
      { artifactSha256: "d".repeat(64) }, { scenario: "other" }, { terminateMs: 3000 },
      { clearMs: 6000 }, { operations: [...scope.operations].reverse() },
      ...scope.operations.map(op => ({ operations: scope.operations.filter(item => item !== op) })),
    ]) expect(matchesQualification({ ...scope, ...change }, record, 15)).toBe(false);
  });

  it("rejects expired evidence, late stop, unknown recovery and missing next job", () => {
    for (const now of [9, 20, NaN]) expect(matchesQualification(scope, record, now)).toBe(false);
    for (const change of [
      { residual: "unknown" }, { protectedUnchanged: false }, { subsequentJob: undefined },
      { terminationRequestMs: 2000.01 }, { independentClosureMs: 5000.01 }, { independentClosureMs: 1 },
    ]) {
      const damaged = JSON.parse(JSON.stringify({ ...record, recovery: { ...record.recovery, ...change } })) as QualificationRecord;
      expect(matchesQualification(scope, damaged, 15)).toBe(false);
    }
  });
});
