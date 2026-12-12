/**
 * The job/result files exchanged between the controller and the Windows
 * in-session agent.
 *
 * The channel is a directory both sides can see. Everything security-relevant
 * is data here: the payload hash, the job id, the writer, the age. The agent
 * refuses a job it cannot verify, and a refusal is a normal result — the
 * controller learns why instead of waiting.
 *
 * See `specs/isolated-ae/tasks.md` T087 and `specs/isolated-ae/plan.md` §3.
 */

import { createHash } from "node:crypto";

import { newRunId } from "../../../runner/run-id.js";
import { isRunId } from "../session/lock.js";
import { JOB_AUTH_ALG, KEY_ID_PATTERN, SIGNATURE_PATTERN, type JobAuth } from "./auth.js";

/**
 * 1.1 adds the controller's `runId`: the agent needs it to write the per-run
 * session marker, and deducing it would be a guess. 1.1 also carries the
 * signatures introduced with the job-execution review.
 */
export const JOB_SCHEMA_VERSION = "1.1";
/** A job older than this is not executed: it may have been replayed. */
export const JOB_MAX_AGE_MS = 10 * 60 * 1000;
/** Tolerance for a controller clock that is slightly ahead of the agent's. */
export const JOB_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
/** A manifest larger than this is refused before it is parsed. */
export const MAX_JOB_BYTES = 64 * 1024;
/** A result larger than this is refused before it is parsed. */
export const MAX_RESULT_BYTES = 1024 * 1024;
/** A payload larger than this is refused before it is decoded. */
export const MAX_PAYLOAD_BYTES = 1024 * 1024;
/** A claim is a fixed, small document; anything larger is not one we wrote. */
export const MAX_CLAIM_BYTES = 16 * 1024;
/** A result names a handful of logs; a map past this is not one we wrote. */
export const MAX_RESULT_ARTIFACTS = 64;

const JOB_ID_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export type JobWriter = {
  readonly host: string;
  readonly user: string;
};

/**
 * The one agent allowed to run this job (T095). An agent that is not this
 * target refuses the job even when its signature is valid: on a channel with
 * more than one agent, every agent would otherwise claim every job.
 */
export type JobTarget = {
  readonly id: string;
  readonly host: string;
  readonly user: string;
};

export type Job = {
  readonly schemaVersion: typeof JOB_SCHEMA_VERSION;
  readonly jobId: string;
  /** The controller's run id; the agent names it in the session marker. */
  readonly runId: string;
  /** ISO-8601. */
  readonly createdAt: string;
  readonly payloadSha256: string;
  /** A bare file name inside the job directory; never a path. */
  readonly payloadFile: string;
  readonly writer: JobWriter;
  /**
   * The agent this job is addressed to, or absent for "this channel's only
   * agent" — the compatibility rule for one release. Signed like every other
   * field: an agent cannot be retargeted without the channel key.
   */
  readonly target?: JobTarget;
  /**
   * The controller's deadline for this job, ISO-8601 (T097). The agent
   * refuses a job whose deadline has passed even when it is still inside the
   * outer `JOB_MAX_AGE_MS` bound, so `recover --force` cannot re-enable a job
   * the controller already gave up on.
   */
  readonly deadline?: string;
  /** The issuer's HMAC over every field above. See `auth.ts`. */
  readonly auth: JobAuth;
};

export type AgentIdentity = {
  readonly id: string;
  readonly host: string;
  readonly user: string;
  readonly sessionId: number;
  readonly version: string;
};

/**
 * The exclusive claim on a job. It is signed like the job and the result:
 * an unsigned claim planted by another channel writer is distinguishable
 * from a real agent's claim, and is reported as a quarantine instead of
 * being mistaken for "another agent is running this".
 */
export type Claim = {
  readonly schemaVersion: typeof JOB_SCHEMA_VERSION;
  readonly jobId: string;
  readonly claimedAt: string;
  readonly agent: AgentIdentity;
  readonly auth: JobAuth;
};

/** `unknown` is a real outcome: the agent could not tell what happened. */
export type JobStatus = "ok" | "failed" | "refused" | "unknown";

export type JobResult = {
  readonly schemaVersion: typeof JOB_SCHEMA_VERSION;
  readonly jobId: string;
  readonly status: JobStatus;
  /** `A8N-*` code when the run was refused or indoubt; null otherwise. */
  readonly code: string | null;
  readonly message: string;
  /** The executed process's exit code, or null when it did not exit normally. */
  readonly exitCode: number | null;
  readonly payloadSha256: string | null;
  readonly agent: AgentIdentity;
  readonly startedAt: string;
  readonly finishedAt: string;
  /**
   * SHA-256 of each artifact the agent published under the result directory,
   * keyed by its relative path. The signature covers this map, so a channel
   * writer without the key can rewrite `stdout.log` but cannot make the
   * rewrite match the digest the signed result names. Absent — a result
   * from an agent that predates the field — the artifacts are unproven.
   */
  readonly artifacts?: Readonly<Record<string, string>>;
  /** The agent's HMAC over every field above. See `auth.ts`. */
  readonly auth: JobAuth;
};

export type DecodeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly detail: string };

/**
 * What the executor is allowed to run. `argv` is never joined into a command
 * line; the first entry is an absolute program and each following entry is one
 * argument.
 */
export type JobPayload = {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
};

export type JobPayloadRules = {
  readonly isAbsolutePath: (value: string) => boolean;
  readonly hasControlCharacter: (value: string) => boolean;
};

const PAYLOAD_KEYS = new Set(["argv", "env", "cwd"]);

export function decodePayload(
  bytes: Uint8Array,
  rules: JobPayloadRules,
): DecodeOutcome<JobPayload> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf-8"));
  } catch {
    return { ok: false, detail: "the payload is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, detail: "the payload is not an object" };
  }
  for (const key of Object.keys(parsed)) {
    if (!PAYLOAD_KEYS.has(key)) {
      return { ok: false, detail: `unknown payload field "${key}"` };
    }
  }

  const argv = parsed["argv"];
  if (!Array.isArray(argv) || argv.length === 0) {
    return { ok: false, detail: "argv must be a non-empty array" };
  }
  const args: string[] = [];
  for (const [index, value] of argv.entries()) {
    if (typeof value !== "string") {
      return { ok: false, detail: `argv[${index}] is not a string` };
    }
    if (rules.hasControlCharacter(value)) {
      return { ok: false, detail: `argv[${index}] contains a control character` };
    }
    args.push(value);
  }
  const program = args[0];
  if (program === undefined || !rules.isAbsolutePath(program)) {
    return { ok: false, detail: "argv[0] must be an absolute path" };
  }

  let env: Record<string, string> | undefined;
  const rawEnv = parsed["env"];
  if (rawEnv !== undefined) {
    if (!isRecord(rawEnv)) {
      return { ok: false, detail: "env must be an object" };
    }
    env = {};
    for (const [key, value] of Object.entries(rawEnv)) {
      if (key === "" || rules.hasControlCharacter(key)) {
        return { ok: false, detail: "env has an empty or invalid name" };
      }
      if (typeof value !== "string") {
        return { ok: false, detail: `env["${key}"] is not a string` };
      }
      env[key] = value;
    }
  }

  let cwd: string | undefined;
  const rawCwd = parsed["cwd"];
  if (rawCwd !== undefined) {
    if (typeof rawCwd !== "string" || !rules.isAbsolutePath(rawCwd)) {
      return { ok: false, detail: "cwd must be an absolute path" };
    }
    if (rules.hasControlCharacter(rawCwd)) {
      return { ok: false, detail: "cwd contains a control character" };
    }
    cwd = rawCwd;
  }

  return {
    ok: true,
    value: {
      argv: args,
      ...(env === undefined ? {} : { env }),
      ...(cwd === undefined ? {} : { cwd }),
    },
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `<UTC timestamp>-<random>`; sortable and unique enough for one controller. */
export function newJobId(now: Date, random: Uint8Array): string {
  // One implementation, shared with the CLI's run ids: a job id and a run id
  // have the same shape and the same collision argument.
  return newRunId(now, random);
}

export function isJobId(value: string): boolean {
  return JOB_ID_PATTERN.test(value);
}

/** The layout both sides share; every path is relative to the channel root. */
export function jobPaths(jobId: string): {
  readonly directory: string;
  readonly manifest: string;
  readonly claim: string;
  readonly resultDirectory: string;
  readonly result: string;
  payload: (fileName: string) => string;
} {
  return {
    directory: `jobs/${jobId}`,
    manifest: `jobs/${jobId}/job.json`,
    claim: `claims/${jobId}.json`,
    resultDirectory: `results/${jobId}`,
    result: `results/${jobId}/result.json`,
    payload: (fileName: string) => `jobs/${jobId}/${fileName}`,
  };
}

/**
 * Where an agent records a claim it could not attribute to a trusted issuer.
 * It stays on the agent's side of the channel; the controller reads it during
 * recovery, not during a normal submit.
 */
export function claimDiagnosticPath(jobId: string): string {
  return `diagnostics/claims/${jobId}.json`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

const JOB_KEYS = new Set([
  "schemaVersion",
  "jobId",
  "runId",
  "createdAt",
  "payloadSha256",
  "payloadFile",
  "writer",
  "target",
  "deadline",
  "auth",
]);
const WRITER_KEYS = new Set(["host", "user"]);
const TARGET_KEYS = new Set(["id", "host", "user"]);
const AUTH_KEYS = new Set(["alg", "keyId", "signature"]);
const RESULT_KEYS = new Set([
  "schemaVersion",
  "jobId",
  "status",
  "code",
  "message",
  "exitCode",
  "payloadSha256",
  "agent",
  "startedAt",
  "finishedAt",
  "artifacts",
  "auth",
]);
const AGENT_KEYS = new Set(["id", "host", "user", "sessionId", "version"]);
const CLAIM_KEYS = new Set(["schemaVersion", "jobId", "claimedAt", "agent", "auth"]);

function decodeAgentIdentity(agent: unknown): DecodeOutcome<AgentIdentity> {
  if (!isRecord(agent)) {
    return { ok: false, detail: "agent is missing" };
  }
  const agentExtra = unknownField(agent, AGENT_KEYS);
  if (agentExtra !== null) {
    return { ok: false, detail: `unknown agent field "${agentExtra}"` };
  }
  const id = stringField(agent, "id");
  const host = stringField(agent, "host");
  const user = stringField(agent, "user");
  const version = stringField(agent, "version");
  const sessionId = agent["sessionId"];
  if (id === null || host === null || user === null || version === null) {
    return { ok: false, detail: "agent identity is incomplete" };
  }
  if (typeof sessionId !== "number" || !Number.isInteger(sessionId) || sessionId <= 0) {
    return { ok: false, detail: "agent.sessionId must be a positive integer" };
  }
  return { ok: true, value: { id, host, user, sessionId, version } };
}

/** The first field this version does not know, or null. Extra fields are refused, never ignored. */
function unknownField(record: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

export function decodeAuthField(parsed: Record<string, unknown>): DecodeOutcome<JobAuth> {
  const auth = parsed["auth"];
  if (!isRecord(auth)) {
    return { ok: false, detail: "auth is missing" };
  }
  const extra = unknownField(auth, AUTH_KEYS);
  if (extra !== null) {
    return { ok: false, detail: `unknown auth field "${extra}"` };
  }
  if (auth["alg"] !== JOB_AUTH_ALG) {
    return { ok: false, detail: `unsupported signature algorithm ${String(auth["alg"])}` };
  }
  const keyId = auth["keyId"];
  const signature = auth["signature"];
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) {
    return { ok: false, detail: "auth.keyId is not in the expected form" };
  }
  if (typeof signature !== "string" || !SIGNATURE_PATTERN.test(signature)) {
    return { ok: false, detail: "auth.signature is not a SHA-256 hex digest" };
  }
  return { ok: true, value: { alg: JOB_AUTH_ALG, keyId, signature } };
}

export function decodeJob(bytes: Uint8Array): DecodeOutcome<Job> {
  if (bytes.length > MAX_JOB_BYTES) {
    return { ok: false, detail: `job.json is larger than ${MAX_JOB_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf-8"));
  } catch {
    return { ok: false, detail: "job.json is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, detail: "job.json is not an object" };
  }
  const extra = unknownField(parsed, JOB_KEYS);
  if (extra !== null) {
    return { ok: false, detail: `unknown job field "${extra}"` };
  }
  if (parsed["schemaVersion"] !== JOB_SCHEMA_VERSION) {
    return { ok: false, detail: `unsupported job schema ${String(parsed["schemaVersion"])}` };
  }
  const jobId = stringField(parsed, "jobId");
  const runId = stringField(parsed, "runId");
  const createdAt = stringField(parsed, "createdAt");
  const payloadSha256 = stringField(parsed, "payloadSha256");
  const payloadFile = stringField(parsed, "payloadFile");
  const writer = parsed["writer"];
  if (
    jobId === null ||
    runId === null ||
    createdAt === null ||
    payloadSha256 === null ||
    payloadFile === null
  ) {
    return { ok: false, detail: "job.json is missing a required field" };
  }
  if (!isJobId(jobId)) {
    return { ok: false, detail: `jobId "${jobId}" is not in the expected form` };
  }
  if (!isRunId(runId)) {
    return { ok: false, detail: `runId "${runId}" is not in the expected form` };
  }
  if (!HASH_PATTERN.test(payloadSha256)) {
    return { ok: false, detail: "payloadSha256 is not a SHA-256 hex digest" };
  }
  if (payloadFile.includes("/") || payloadFile.includes("\\") || payloadFile === "..") {
    return { ok: false, detail: `payloadFile "${payloadFile}" is a path, not a file name` };
  }
  if (!isRecord(writer)) {
    return { ok: false, detail: "writer is missing" };
  }
  const writerExtra = unknownField(writer, WRITER_KEYS);
  if (writerExtra !== null) {
    return { ok: false, detail: `unknown writer field "${writerExtra}"` };
  }
  const host = stringField(writer, "host");
  const user = stringField(writer, "user");
  if (host === null || user === null) {
    return { ok: false, detail: "writer.host and writer.user are required" };
  }
  const auth = decodeAuthField(parsed);
  if (!auth.ok) {
    return auth;
  }
  const rawTarget = parsed["target"];
  let target: JobTarget | undefined;
  if (rawTarget !== undefined) {
    if (!isRecord(rawTarget)) {
      return { ok: false, detail: "target is not an object" };
    }
    const targetExtra = unknownField(rawTarget, TARGET_KEYS);
    if (targetExtra !== null) {
      return { ok: false, detail: `unknown target field "${targetExtra}"` };
    }
    const id = stringField(rawTarget, "id");
    const targetHost = stringField(rawTarget, "host");
    const targetUser = stringField(rawTarget, "user");
    if (id === null || targetHost === null || targetUser === null) {
      return { ok: false, detail: "target.id, target.host and target.user are required" };
    }
    target = { id, host: targetHost, user: targetUser };
  }
  const rawDeadline = parsed["deadline"];
  let deadline: string | undefined;
  if (rawDeadline !== undefined) {
    if (typeof rawDeadline !== "string" || Number.isNaN(Date.parse(rawDeadline))) {
      return { ok: false, detail: "deadline must be an ISO-8601 timestamp" };
    }
    deadline = rawDeadline;
  }
  return {
    ok: true,
    value: {
      schemaVersion: JOB_SCHEMA_VERSION,
      jobId,
      runId,
      createdAt,
      payloadSha256,
      payloadFile,
      writer: { host, user },
      ...(target === undefined ? {} : { target }),
      ...(deadline === undefined ? {} : { deadline }),
      auth: auth.value,
    },
  };
}

export function encodeJob(job: Job): Uint8Array {
  return Buffer.from(`${JSON.stringify(job, null, 2)}\n`, "utf-8");
}

export type JobCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "A8N-JOB-001"; readonly detail: string };

export type ValidateInput = {
  /** The directory the job was found in; a job in someone else's id is rejected. */
  readonly directoryJobId: string;
  readonly job: Job;
  readonly payload: Uint8Array;
  readonly now: Date;
  readonly maxAgeMs?: number;
  readonly futureToleranceMs?: number;
};

/** Every reason the agent must not execute a job. */
export function validateJob(input: ValidateInput): JobCheck {
  const { job } = input;
  if (job.jobId !== input.directoryJobId) {
    return {
      ok: false,
      code: "A8N-JOB-001",
      detail: `job.json says "${job.jobId}" but it is in "${input.directoryJobId}"`,
    };
  }
  const actual = sha256Hex(input.payload);
  if (actual !== job.payloadSha256) {
    return {
      ok: false,
      code: "A8N-JOB-001",
      detail: `payload hash ${actual} does not match the declared ${job.payloadSha256}`,
    };
  }
  const created = Date.parse(job.createdAt);
  if (Number.isNaN(created)) {
    return { ok: false, code: "A8N-JOB-001", detail: `createdAt "${job.createdAt}" is not a date` };
  }
  const age = input.now.getTime() - created;
  const tolerance = input.futureToleranceMs ?? JOB_FUTURE_TOLERANCE_MS;
  if (age < -tolerance) {
    return {
      ok: false,
      code: "A8N-JOB-001",
      detail: `createdAt is ${Math.round(-age / 1000)}s in the future; clocks disagree`,
    };
  }
  const maxAge = input.maxAgeMs ?? JOB_MAX_AGE_MS;
  if (age > maxAge) {
    return {
      ok: false,
      code: "A8N-JOB-001",
      detail: `job is ${Math.round(age / 1000)}s old, beyond the ${Math.round(maxAge / 1000)}s limit; it may be a replay`,
    };
  }
  // The controller's own deadline is tighter than the replay bound: a job
  // the controller already gave up on must not run just because it is young.
  if (job.deadline !== undefined) {
    const deadline = Date.parse(job.deadline);
    if (input.now.getTime() > deadline) {
      return {
        ok: false,
        code: "A8N-JOB-001",
        detail:
          `the job's deadline ${job.deadline} has passed; the controller already ` +
          "gave up on it, so it is refused rather than re-enabled",
      };
    }
  }
  return { ok: true };
}

export function encodeResult(result: JobResult): Uint8Array {
  return Buffer.from(`${JSON.stringify(result, null, 2)}\n`, "utf-8");
}

export function decodeResult(bytes: Uint8Array): DecodeOutcome<JobResult> {
  if (bytes.length > MAX_RESULT_BYTES) {
    return { ok: false, detail: `result.json is larger than ${MAX_RESULT_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf-8"));
  } catch {
    return { ok: false, detail: "result.json is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, detail: "result.json is not an object" };
  }
  const extra = unknownField(parsed, RESULT_KEYS);
  if (extra !== null) {
    return { ok: false, detail: `unknown result field "${extra}"` };
  }
  if (parsed["schemaVersion"] !== JOB_SCHEMA_VERSION) {
    return { ok: false, detail: `unsupported result schema ${String(parsed["schemaVersion"])}` };
  }
  const jobId = stringField(parsed, "jobId");
  const message = stringField(parsed, "message");
  const startedAt = stringField(parsed, "startedAt");
  const finishedAt = stringField(parsed, "finishedAt");
  if (jobId === null || message === null || startedAt === null || finishedAt === null) {
    return { ok: false, detail: "result.json is missing a required field" };
  }
  if (!isJobId(jobId)) {
    return { ok: false, detail: `jobId "${jobId}" is not in the expected form` };
  }
  const started = Date.parse(startedAt);
  const finished = Date.parse(finishedAt);
  if (Number.isNaN(started) || Number.isNaN(finished)) {
    return { ok: false, detail: "startedAt and finishedAt must be ISO-8601 timestamps" };
  }
  if (finished < started) {
    return { ok: false, detail: "finishedAt is before startedAt" };
  }
  const statusValue = parsed["status"];
  if (
    statusValue !== "ok" &&
    statusValue !== "failed" &&
    statusValue !== "refused" &&
    statusValue !== "unknown"
  ) {
    return { ok: false, detail: `unknown result status ${String(statusValue)}` };
  }
  const rawCode = parsed["code"];
  if (rawCode !== null && rawCode !== undefined && typeof rawCode !== "string") {
    return { ok: false, detail: "code must be a string or null" };
  }
  const code = typeof rawCode === "string" ? rawCode : null;
  if (statusValue === "refused" && code === null) {
    return { ok: false, detail: "a refused result must carry a code" };
  }
  const rawExitCode = parsed["exitCode"];
  if (
    rawExitCode !== null &&
    rawExitCode !== undefined &&
    (typeof rawExitCode !== "number" || !Number.isInteger(rawExitCode))
  ) {
    return { ok: false, detail: "exitCode must be an integer or null" };
  }
  const exitCode = typeof rawExitCode === "number" ? rawExitCode : null;
  if (statusValue === "ok" && exitCode !== 0) {
    return { ok: false, detail: "an ok result must carry exit code 0" };
  }
  const rawHash = parsed["payloadSha256"];
  if (rawHash !== null && rawHash !== undefined && (typeof rawHash !== "string" || !HASH_PATTERN.test(rawHash))) {
    return { ok: false, detail: "payloadSha256 must be a SHA-256 hex digest or null" };
  }
  const identity = decodeAgentIdentity(parsed["agent"]);
  if (!identity.ok) {
    return identity;
  }
  const artifacts = decodeArtifactDigests(parsed["artifacts"]);
  if (artifacts !== undefined && !artifacts.ok) {
    return artifacts;
  }
  const auth = decodeAuthField(parsed);
  if (!auth.ok) {
    return auth;
  }
  return {
    ok: true,
    value: {
      schemaVersion: JOB_SCHEMA_VERSION,
      jobId,
      status: statusValue,
      code,
      message,
      exitCode,
      payloadSha256: typeof rawHash === "string" ? rawHash : null,
      agent: identity.value,
      startedAt,
      finishedAt,
      ...(artifacts?.ok === true ? { artifacts: artifacts.value } : {}),
      auth: auth.value,
    },
  };
}

/**
 * An artifact name is a relative path inside the result directory: no
 * absolute path, no parent segment, no backslash (the channel separator is
 * `/`), no control characters.
 */
export function isResultArtifactPath(name: string): boolean {
  if (name === "" || name.startsWith("/") || name.endsWith("/") || name.includes("\\")) {
    return false;
  }
  for (const character of name) {
    if ((character.codePointAt(0) ?? 0) <= 0x1f) {
      return false;
    }
  }
  return !name.split("/").includes("..");
}

function decodeArtifactDigests(
  value: unknown,
): DecodeOutcome<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return { ok: false, detail: "artifacts must be an object" };
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_RESULT_ARTIFACTS) {
    return {
      ok: false,
      detail: `artifacts names ${entries.length} files, beyond the ${MAX_RESULT_ARTIFACTS} limit`,
    };
  }
  const digests: Record<string, string> = {};
  for (const [name, digest] of entries) {
    if (!isResultArtifactPath(name)) {
      return { ok: false, detail: `artifact name "${name}" is not a path inside the result directory` };
    }
    if (typeof digest !== "string" || !HASH_PATTERN.test(digest)) {
      return { ok: false, detail: `artifact "${name}" has no SHA-256 digest` };
    }
    digests[name] = digest;
  }
  return { ok: true, value: digests };
}

export function encodeClaim(claim: Claim): Uint8Array {
  return Buffer.from(`${JSON.stringify(claim, null, 2)}\n`, "utf-8");
}

/**
 * Parse a claim. A claim is proof that a real agent took the job: its
 * signature distinguishes that from a file another channel writer planted to
 * deny the job.
 */
export function decodeClaim(bytes: Uint8Array): DecodeOutcome<Claim> {
  if (bytes.length > MAX_CLAIM_BYTES) {
    return { ok: false, detail: `the claim is larger than ${MAX_CLAIM_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString("utf-8"));
  } catch {
    return { ok: false, detail: "the claim is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, detail: "the claim is not an object" };
  }
  const extra = unknownField(parsed, CLAIM_KEYS);
  if (extra !== null) {
    return { ok: false, detail: `unknown claim field "${extra}"` };
  }
  if (parsed["schemaVersion"] !== JOB_SCHEMA_VERSION) {
    return { ok: false, detail: `unsupported claim schema ${String(parsed["schemaVersion"])}` };
  }
  const jobId = stringField(parsed, "jobId");
  const claimedAt = stringField(parsed, "claimedAt");
  if (jobId === null || claimedAt === null) {
    return { ok: false, detail: "the claim is missing a required field" };
  }
  if (!isJobId(jobId)) {
    return { ok: false, detail: `jobId "${jobId}" is not in the expected form` };
  }
  if (Number.isNaN(Date.parse(claimedAt))) {
    return { ok: false, detail: "claimedAt must be an ISO-8601 timestamp" };
  }
  const identity = decodeAgentIdentity(parsed["agent"]);
  if (!identity.ok) {
    return identity;
  }
  const auth = decodeAuthField(parsed);
  if (!auth.ok) {
    return auth;
  }
  return {
    ok: true,
    value: {
      schemaVersion: JOB_SCHEMA_VERSION,
      jobId,
      claimedAt,
      agent: identity.value,
      auth: auth.value,
    },
  };
}
