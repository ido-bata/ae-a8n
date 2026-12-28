/** Deployment preflight only. A scope match never grants execution or user input. */
export interface ExecutionScope {
  readonly executorSha256: string;
  readonly artifactSha256: string;
  readonly platform: NodeJS.Platform;
  readonly hostBuild: string;
  readonly transport: string;
  readonly target: string;
  readonly generation: string;
  readonly scenario: string;
  readonly operations: readonly string[];
  readonly terminateMs: number;
  readonly clearMs: number;
}

export interface QualificationRecord {
  readonly schema: "ae-a8n.execution-qualification/v1";
  readonly scope: ExecutionScope;
  readonly validFromMs: number;
  readonly expiresMs: number;
  readonly evidenceSha256: string;
  readonly recovery: {
    readonly terminationRequestMs: number;
    readonly independentClosureMs: number;
    readonly residual: "zero";
    readonly protectedUnchanged: true;
    readonly subsequentJob: "passed";
  };
}

export type ExecutionCoverage =
  | { readonly status: "unverified"; readonly reason: "invalid-scope" | "no-applicable-evidence" }
  | { readonly status: "covered"; readonly record: QualificationRecord };

// Only reviewed real-host evidence may enter this catalog. In particular,
// neither the job nor an environment variable can supply a qualification.
const reviewed: readonly QualificationRecord[] = [];

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function digest(value: unknown): boolean {
  return text(value) && /^[a-f0-9]{64}$/.test(value);
}

function valid(scope: ExecutionScope): boolean {
  if (!scope || !digest(scope.executorSha256) || !digest(scope.artifactSha256) ||
      ![scope.platform, scope.hostBuild, scope.transport, scope.target, scope.generation, scope.scenario].every(text) ||
      !Number.isSafeInteger(scope.terminateMs) || scope.terminateMs <= 0 ||
      !Number.isSafeInteger(scope.clearMs) || scope.clearMs < scope.terminateMs ||
      !Array.isArray(scope.operations) || !scope.operations.length) return false;
  const operations = [...scope.operations];
  return operations.every(text) && new Set(operations).size === operations.length;
}

/** Internal matcher for catalog validation; not an authorization API. */
export function matchesQualification(scope: ExecutionScope, record: QualificationRecord, now: number): boolean {
  if (!valid(scope) || record?.schema !== "ae-a8n.execution-qualification/v1" ||
      !valid(record.scope) || !digest(record.evidenceSha256) ||
      !Number.isSafeInteger(record.validFromMs) || !Number.isSafeInteger(record.expiresMs) ||
      !Number.isSafeInteger(now) || record.validFromMs > now || now >= record.expiresMs) return false;
  const { recovery, scope: measured } = record;
  return recovery?.residual === "zero" && recovery.protectedUnchanged === true &&
    recovery.subsequentJob === "passed" &&
    Number.isFinite(recovery.terminationRequestMs) && recovery.terminationRequestMs >= 0 &&
    recovery.terminationRequestMs <= scope.terminateMs &&
    Number.isFinite(recovery.independentClosureMs) &&
    recovery.independentClosureMs >= recovery.terminationRequestMs &&
    recovery.independentClosureMs <= scope.clearMs &&
    scope.executorSha256 === measured.executorSha256 && scope.artifactSha256 === measured.artifactSha256 &&
    scope.platform === measured.platform && scope.hostBuild === measured.hostBuild &&
    scope.transport === measured.transport && scope.target === measured.target &&
    scope.generation === measured.generation && scope.scenario === measured.scenario &&
    scope.terminateMs === measured.terminateMs && scope.clearMs === measured.clearMs &&
    scope.operations.length === measured.operations.length &&
    scope.operations.every((operation, i) => operation === measured.operations[i]);
}

export function executionCoverage(scope: ExecutionScope): ExecutionCoverage {
  if (!valid(scope)) return { status: "unverified", reason: "invalid-scope" };
  const now = Date.now();
  const record = reviewed.find(entry => matchesQualification(scope, entry, now));
  return record ? { status: "covered", record: structuredClone(record) }
    : { status: "unverified", reason: "no-applicable-evidence" };
}
