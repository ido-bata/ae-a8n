/**
 * Execution & Lease Store (#507, specs/resilient-operation-control §3.1,
 * decisions.md §2.1).
 *
 * The observation store (`supervision.json`) records what the monitor
 * saw; this store records what the driver *did*: every dispatched
 * request's lifecycle — sent, settled, timed out, or left `unknown` —
 * joined to the observation store by `epoch` + request `id`.
 *
 * Writer discipline mirrors the supervision document: one schema-
 * versioned JSON per session directory, atomic tmp+rename writes (0600),
 * honest reads (absent / corrupt / future-epoch are distinguished, never
 * guessed), and a per-generation fencing token so a stale driver cannot
 * overwrite a newer session generation's record.
 *
 * Epoch handoff: when a new driver generation opens the store, requests
 * the previous generation left `in-flight`/`timed-out` are reconciled to
 * `unknown` — their outcome is unproven across the restart and they are
 * NEVER resent (ADR-0003). Settled history carries over untouched.
 */

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { writeOrStorageError } from "../platform/storage-diagnostic.js";

export const EXECUTION_SCHEMA_VERSION = "ae-a8n.execution/v1";
export const EXECUTION_STATE_FILE = "execution.json";
/** Settled history is bounded; unresolved records are never dropped. */
export const MAX_EXECUTION_REQUESTS = 100;

export type ExecutionRequestState =
  | "in-flight"
  | "settled"
  | "timed-out"
  | "unknown"
  | "acknowledged";
export type ExecutionRequestOutcome = "ok" | "error" | "timeout" | "recovered";
/**
 * How a consumer disposed an `unknown` request (#510): `reconciled` —
 * an authoritative readback or recorded result proved what happened;
 * `discarded` — the affected work copy was abandoned or regenerated from
 * a known state under the consumer's authorization. The request's true
 * outcome stays unproven; the resolution records the disposition, not a
 * guessed result.
 */
export type ExecutionRequestResolution = "reconciled" | "discarded";
/** States whose outcome is not yet proven — the unresolved projection. */
export type ExecutionUnresolvedState = "in-flight" | "timed-out" | "unknown";

export type ExecutionRequestRecord = {
  readonly id: string;
  readonly method: string;
  readonly transport: string | null;
  /** Side-effect class fixed before the outcome was read (#342). */
  readonly effectClass: string;
  /** UNKNOWN-hold scope from the operation contract (#507). */
  readonly effectScope: string;
  readonly state: ExecutionRequestState;
  /** ISO-8601; when the request was dispatched. */
  readonly since: string;
  /** ISO-8601; when the outcome was recorded, null while unresolved. */
  readonly settledAt: string | null;
  readonly outcome: ExecutionRequestOutcome | null;
  /** Present only on `acknowledged` records: the consumer's disposition. */
  readonly resolution?: ExecutionRequestResolution;
};

export type ExecutionStateDoc = {
  readonly schemaVersion: typeof EXECUTION_SCHEMA_VERSION;
  /** The driver session generation that owns this record (#507). */
  readonly epoch: string | null;
  /** Monotonic publish counter within this store file. */
  readonly revision: number;
  /** Fencing token of the writer generation that published. */
  readonly fencingToken: string | null;
  readonly requests: readonly ExecutionRequestRecord[];
  readonly updatedAt: string;
};

export function executionStatePath(sessionDir: string): string {
  return join(sessionDir, EXECUTION_STATE_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REQUEST_STATES = new Set<string>([
  "in-flight",
  "settled",
  "timed-out",
  "unknown",
  "acknowledged",
]);
const REQUEST_OUTCOMES = new Set<string>(["ok", "error", "timeout", "recovered"]);

function isExecutionRequest(value: unknown): value is ExecutionRequestRecord {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["method"] === "string" &&
    typeof value["since"] === "string" &&
    typeof value["state"] === "string" &&
    REQUEST_STATES.has(value["state"]) &&
    (value["settledAt"] === null || typeof value["settledAt"] === "string") &&
    (value["outcome"] === null ||
      (typeof value["outcome"] === "string" && REQUEST_OUTCOMES.has(value["outcome"])))
  );
}

/** Validate a parsed document; null means corrupt, never partially trusted. */
export function decodeExecutionDoc(value: unknown): ExecutionStateDoc | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value["schemaVersion"] !== EXECUTION_SCHEMA_VERSION) {
    return null;
  }
  if (value["epoch"] !== null && typeof value["epoch"] !== "string") {
    return null;
  }
  if (
    typeof value["revision"] !== "number" ||
    !Number.isInteger(value["revision"]) ||
    value["revision"] < 0
  ) {
    return null;
  }
  if (
    value["fencingToken"] !== null &&
    typeof value["fencingToken"] !== "string"
  ) {
    return null;
  }
  if (
    !Array.isArray(value["requests"]) ||
    !value["requests"].every(isExecutionRequest)
  ) {
    return null;
  }
  if (typeof value["updatedAt"] !== "string") {
    return null;
  }
  return value as unknown as ExecutionStateDoc;
}

export type ReadExecutionResult =
  | { readonly kind: "state"; readonly doc: ExecutionStateDoc }
  | { readonly kind: "absent" }
  | { readonly kind: "corrupt"; readonly detail: string };

/** Read and validate the execution document. Never throws for bad content. */
export function readExecutionState(sessionDir: string): ReadExecutionResult {
  const path = executionStatePath(sessionDir);
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "corrupt", detail: `execution state exists but cannot be read: ${path}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "corrupt", detail: `execution state is not valid JSON: ${path}` };
  }
  const doc = decodeExecutionDoc(parsed);
  if (doc === null) {
    return { kind: "corrupt", detail: `execution state failed schema validation: ${path}` };
  }
  return { kind: "state", doc };
}

/** Remove the execution document; used by session teardown. Idempotent. */
export function removeExecutionState(sessionDir: string): void {
  try {
    rmSync(executionStatePath(sessionDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

export type ExecutionStoreOptions = {
  /** The driver session generation (`driver.sessionId`) that owns writes. */
  readonly epoch: string;
  readonly now?: () => Date;
};

/**
 * The driver's write handle on the execution store. One instance per
 * driver; every mutation republishes the whole document atomically.
 */
export class ExecutionRequestStore {
  readonly #sessionDir: string;
  readonly #epoch: string;
  readonly #now: () => Date;
  readonly #fencingToken: string;
  #doc: ExecutionStateDoc;
  #revision: number;

  constructor(sessionDir: string, options: ExecutionStoreOptions) {
    this.#sessionDir = sessionDir;
    this.#epoch = options.epoch;
    this.#now = options.now ?? (() => new Date());
    this.#fencingToken = `exec-${randomUUID()}`;

    const existing = readExecutionState(sessionDir);
    const at = this.#now().toISOString();
    if (existing.kind === "state") {
      const epochChanged = existing.doc.epoch !== options.epoch;
      const carried = existing.doc.requests.map((request) =>
        // Epoch handoff only: an outcome the previous generation never
        // proved is `unknown`, never silently settled or resent. A store
        // reopened under the SAME epoch keeps its live records untouched.
        epochChanged &&
        (request.state === "in-flight" || request.state === "timed-out")
          ? { ...request, state: "unknown" as const, settledAt: at }
          : request,
      );
      this.#doc = {
        ...existing.doc,
        epoch: options.epoch,
        requests: carried,
        updatedAt: at,
      };
      this.#revision = existing.doc.revision;
    } else {
      // Absent or corrupt: a corrupt file is never silently continued —
      // the fresh document starts empty and the corruption stays visible
      // to whoever reads the directory.
      this.#doc = {
        schemaVersion: EXECUTION_SCHEMA_VERSION,
        epoch: options.epoch,
        revision: 0,
        fencingToken: null,
        requests: [],
        updatedAt: at,
      };
      this.#revision = 0;
    }
  }

  /** Requests whose outcome is not yet proven (for supervision joins). */
  unresolvedRequests(): readonly (ExecutionRequestRecord & {
    readonly state: ExecutionUnresolvedState;
  })[] {
    return this.#doc.requests.filter(
      (request): request is ExecutionRequestRecord & {
        readonly state: ExecutionUnresolvedState;
      } =>
        request.state === "in-flight" ||
        request.state === "timed-out" ||
        request.state === "unknown",
    );
  }

  /**
   * Dispose one `unknown` request under consumer authorization (#510):
   * `reconciled` when an authoritative readback or recorded result proved
   * what happened, `discarded` when the affected work copy was abandoned
   * or regenerated from a known state. Only `unknown` records transition
   * — a settled, in-flight or already-acknowledged id is refused, so the
   * release can never rewrite proven history. Returns whether the record
   * transitioned.
   */
  acknowledgeUnknown(
    id: string,
    resolution: ExecutionRequestResolution,
  ): boolean {
    const target = this.#doc.requests.find((request) => request.id === id);
    if (target === undefined || target.state !== "unknown") {
      return false;
    }
    const at = this.#now().toISOString();
    this.#doc = {
      ...this.#doc,
      requests: this.#doc.requests.map((request) =>
        request.id === id
          ? {
              ...request,
              state: "acknowledged" as const,
              settledAt: at,
              resolution,
            }
          : request,
      ),
    };
    this.#persist();
    return true;
  }

  /** Record that a request was dispatched. Upserts by request id. */
  recordRequestSent(record: {
    readonly id: string;
    readonly method: string;
    readonly transport: string | null;
    readonly effectClass: string;
    readonly effectScope: string;
    readonly since: string;
  }): void {
    const entry: ExecutionRequestRecord = {
      id: record.id,
      method: record.method,
      transport: record.transport,
      effectClass: record.effectClass,
      effectScope: record.effectScope,
      state: "in-flight",
      since: record.since,
      settledAt: null,
      outcome: null,
    };
    this.#doc = {
      ...this.#doc,
      requests: [
        ...this.#doc.requests.filter((request) => request.id !== record.id),
        entry,
      ],
    };
    this.#persist();
  }

  /** Record the settled outcome of a dispatched request. */
  recordRequestSettled(
    id: string,
    outcome: {
      readonly state: Exclude<ExecutionRequestState, "in-flight">;
      readonly outcome: ExecutionRequestOutcome;
    },
    deferTimeout = false,
  ): void {
    const at = this.#now().toISOString();
    this.#doc = {
      ...this.#doc,
      requests: this.#doc.requests.map((request) =>
        request.id === id
          ? { ...request, state: outcome.state, outcome: outcome.outcome, settledAt: at }
          : request,
      ),
    };
    if (deferTimeout && outcome.state === "timed-out") {
      // The durable in-flight row already recovers as UNKNOWN. Never let
      // a delayed timeout flush replace a newer generation or later write.
      const revision = this.#revision;
      setImmediate(() => {
        if (revision !== this.#revision) return;
        try {
          this.#persist(true);
        } catch {
          // Keep the unresolved dispatch record on disk.
        }
      }).unref();
      return;
    }
    this.#persist();
  }

  #persist(deferred = false): void {
    // Fencing: a different writer token belongs to another generation.
    // Same epoch + foreign token is a contract violation — refuse rather
    // than interleave two writers of one generation. A different epoch is
    // a legitimate successor (the constructor already reconciled its
    // unresolved requests to `unknown`).
    const disk = readExecutionState(this.#sessionDir);
    if (deferred && (disk.kind !== "state" || disk.doc.epoch !== this.#epoch ||
        disk.doc.fencingToken !== this.#fencingToken || disk.doc.revision !== this.#revision)) return;
    if (disk.kind === "state" && disk.doc.fencingToken !== null) {
      const foreign = disk.doc.fencingToken !== this.#fencingToken;
      const sameEpoch = disk.doc.epoch === this.#epoch;
      if (foreign && sameEpoch) {
        return;
      }
    }
    this.#revision += 1;
    const bounded = boundRequests(this.#doc.requests);
    this.#doc = {
      ...this.#doc,
      revision: this.#revision,
      fencingToken: this.#fencingToken,
      requests: bounded,
      updatedAt: this.#now().toISOString(),
    };
    mkdirSync(this.#sessionDir, { recursive: true, mode: 0o700 });
    const path = executionStatePath(this.#sessionDir);
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    const contents = `${JSON.stringify(this.#doc, null, 2)}\n`;
    writeOrStorageError(
      path,
      () => {
        writeFileSync(tmp, contents, { mode: 0o600 });
        renameSync(tmp, path);
      },
      Buffer.byteLength(contents, "utf-8"),
    );
  }
}

/** Keep unresolved records forever; bound settled history. */
function boundRequests(
  requests: readonly ExecutionRequestRecord[],
): readonly ExecutionRequestRecord[] {
  if (requests.length <= MAX_EXECUTION_REQUESTS) {
    return requests;
  }
  const unresolved = requests.filter(
    (request) => request.state === "in-flight" || request.state === "timed-out" || request.state === "unknown",
  );
  const settled = requests.filter(
    (request) => request.state === "settled" || request.state === "acknowledged",
  );
  const keepSettled = Math.max(0, MAX_EXECUTION_REQUESTS - unresolved.length);
  return [...unresolved, ...settled.slice(-keepSettled)];
}
