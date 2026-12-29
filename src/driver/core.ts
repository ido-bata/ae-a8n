/**
 * The driver: request in, result out, everything else hidden.
 *
 * Callers of the public API never touch this class. It exists so the transport
 * (real After Effects process, fake host, future CEP socket) can change without
 * the API surface moving.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { entryScriptPath, stageHostScript, writeBootstrapScript } from "./bootstrap.js";
import type { MacSession } from "./runtime/mac-session.js";
import { classifyAnomaly, type AnomalyKind } from "./recover/anomaly.js";
import { classifyOperationRetry } from "./recover/operation-policy.js";
import {
  operationContract,
  unknownContinuationFor,
  type EffectScope,
  type OperationContract,
} from "../operations/contract.js";
import {
  ExecutionRequestStore,
  type ExecutionRequestResolution,
} from "./request-store.js";
import {
  recoveryEvidenceRecord,
  writeRecoveryEvidence,
} from "./recover/recovery-evidence.js";
import type { HostRecovery } from "./recover/recovery.js";
import {
  collectSessionDiagnostics,
  type DiagnosticsOptions,
  type SessionDiagnostics,
} from "./runtime/session-diagnostics.js";
import { errorMessage } from "../errors.js";
import {
  clearLaunchProvenance,
  recordLaunchProvenance,
} from "./hosts/launch-provenance.js";
import {
  HostQuitTimeoutError,
  READINESS_TIMEOUT_MS,
  ScriptInvocationError,
  ScriptInvocationTransport,
} from "./script-invocation.js";
import type {
  HostAttestation,
  HostOwnership,
  HostTransport,
  OwnedProcess,
  PendingLaunch,
} from "./transport.js";
import { assertDispatchBudget, ScriptNotSentError } from "./transport.js";
import { DISPATCHER_TRANSPORT_KIND } from "./transport.js";
import {
  transportPathProfile,
  type ReadinessStageRecord,
  type ReadinessStageStatus,
} from "../operations/readiness.js";
import type { OperationPath } from "../operations/contract.js";

export type StopOptions = {
  /** "discard" permits throwing away the open project's unsaved changes. */
  readonly unsavedChanges?: "refuse" | "discard";
};

export type StopDeadline = {
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly check: () => void;
};

export type StopResult = {
  /** Whether After Effects was asked to quit, and exited. */
  readonly quit: boolean;
  readonly ownership: HostOwnership;
  /** Why it was not quit. */
  readonly reason?: string;
};
import {
  HostError,
  ProtocolError,
  parseRequestEnvelope,
  parseRequestResult,
  type RequestEnvelope,
} from "../protocol/envelope.js";
import {
  REQUEST_POLL_INTERVAL_MS,
  REQUEST_POLL_MAX_INTERVAL_MS,
  createSessionPaths,
  nextRequestId,
  probeResult,
  writeRequest,
  writeSessionManifest,
  type SessionPaths,
} from "../protocol/workspace.js";
import type { TraceRecorder, TraceStatus, TraceStepTiming } from "../trace.js";
import type {
  PendingRequest,
  SupervisionPhase,
  SupervisionReport,
  SupervisionStateDoc,
  SupervisionWindow,
} from "../supervision/types.js";
import type { SupervisionEvent } from "../supervision/machine.js";
import type { ProbeCensus, ProbeSnapshot } from "../supervision/observe/probe.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const DEFAULT_HOST_SCRIPT = resolve(PACKAGE_ROOT, "host", "a8n.js");

/**
 * What the host looked like when an operation timed out. A timeout alone
 * cannot tell "the process died" from "the process is alive but blocked" —
 * the driver asks the transport and the recovery outcome, and records the
 * answer here so a caller never has to guess (and never retries blind).
 *
 * - `gone`: the host process is proven absent.
 * - `unresponsive`: the host process exists but did not answer.
 * - `modal`: a blocking window was observed during recovery.
 * - `unknown`: neither could be determined. Never upgraded to a guess.
 */
export type HostCondition = "gone" | "unresponsive" | "modal" | "unknown";

const HOST_CONDITION_NOTES: Record<HostCondition, string> = {
  gone: "; the After Effects process is gone",
  unresponsive: "; the After Effects process is still running but did not answer",
  modal: "; a modal window may be blocking After Effects",
  unknown: "; whether the After Effects process is still running could not be determined",
};

/**
 * Appended when the unreadable result file is empty. An empty file means the
 * host opened it but not one byte was ever written — the signature of
 * After Effects refusing script file writes
 * (`Pref_SCRIPTING_FILE_NETWORK_SECURITY = "0"`, issue #188). It is a hint,
 * not a verdict: a host that died mid-write leaves the same file.
 */
const EMPTY_RESULT_HINT =
  " The file is empty: the host opened it but wrote nothing, which is what " +
  "After Effects produces when script file/network access is disabled " +
  '(Settings > Scripting & Expressions > "Allow Scripts to Write Files and Access Network").';

export class TimeoutError extends Error {
  readonly delivery = "unknown";
  readonly closure = "unverified";
  readonly method: string;
  readonly timeoutMs: number;
  /** What the host looked like at the deadline, when the driver could classify it. */
  readonly hostCondition?: HostCondition;
  /**
   * The taxonomy class of the blocking window behind a `modal` condition
   * (#523), when supervision classified one — e.g.
   * `after-effects-second-script`. Absent when no classified window was
   * observed; the condition alone never implies a class.
   */
  readonly blockingDialogClass?: string;
  /**
   * Wall-clock milliseconds the call took until this error was built —
   * the operation budget *plus* whatever the post-timeout checks (recovery
   * wait, host-state census) added (#324). Reported so the message never
   * implies the whole call fit inside `timeoutMs`.
   */
  readonly elapsedMs?: number;

  constructor(
    method: string,
    timeoutMs: number,
    hostCondition?: HostCondition,
    elapsedMs?: number,
    blockingDialogClass?: string,
    readonly phase?: "invoke" | "response" | "process-spawn" | "scriptable-wait" | "handshake",
    readonly requestId?: string,
    protocolCause?: ProtocolError,
  ) {
    super(
      `After Effects did not answer ${method} within ${timeoutMs}ms` +
        (hostCondition === undefined ? "" : HOST_CONDITION_NOTES[hostCondition]) +
        (elapsedMs === undefined ? "" : `; the call took ${elapsedMs}ms in total`) +
        (protocolCause === undefined ? "" : `; ${protocolCause.message}`),
      protocolCause === undefined ? undefined : { cause: protocolCause },
    );
    this.name = "TimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
    if (hostCondition !== undefined) {
      this.hostCondition = hostCondition;
    }
    if (elapsedMs !== undefined) {
      this.elapsedMs = elapsedMs;
    }
    if (blockingDialogClass !== undefined) {
      this.blockingDialogClass = blockingDialogClass;
    }
  }
}

/**
 * Why a readiness wait ended without a ready host (#444). The vocabulary is
 * deliberately small and honest:
 *
 * - `modal-blocked`: supervision observed a blocking window. `code` carries
 *   `modal-blocked:<dialogClass>` (or `modal-blocked:unclassified` when the
 *   taxonomy matched nothing) and `modal` carries the window's tier — a
 *   `human-required` window is recorded, never pressed.
 * - `still-launching`: the readiness budget ran out and no After Effects
 *   process could be proven at all — it may simply not have appeared yet.
 * - `probe-failure`: the probe was actively refused or errored (denied
 *   Apple Event, launcher failure, host gone), or the host process is gone.
 * - `timeout`: the budget ran out with the host process present but silent.
 *   An AX-invisible modal cannot be ruled out in this state — the honest
 *   answer is "unanswered", not a guessed cause.
 */
export type ReadinessReason = "modal-blocked" | "still-launching" | "probe-failure" | "timeout";

/** The blocking window a `modal-blocked` readiness failure saw, classified. */
export type ReadinessModal = {
  /** Registered taxonomy class, or null when nothing matched. */
  readonly dialogClass: string | null;
  /** The supervision tier (`human-required`, `auto-safe`, `unknown`, …). */
  readonly tier: string | null;
  /** The diagnostic code the class carries, when it has one. */
  readonly code: string | null;
  readonly title: string;
  /** Host-level state the observation reported. */
  readonly host: string;
};

/**
 * What one direct read-only probe observation saw at the moment a
 * readiness wait failed (#452). The durable supervision document can be
 * blind while the target sits inside the probe's startup grace, so the
 * failure carries the census/AX evidence a single `probe.observe()` could
 * prove — `timeout` (the host is alive but silent) and "alive, but the
 * screen is unusable to the accessibility layer" stop collapsing into
 * the same answer. Absent when no observation could run at all:
 * unproven, never a guessed clean state.
 */
export type ReadinessObservation = {
  /** The probe's own failure reason, when observation itself failed. */
  readonly probeError?: string;
  /** Census counts; null when the probe has no census to report. */
  readonly census: ProbeCensus | null;
  /**
   * The census lists windows the listing cannot account for — an empty
   * or wholly unattributed listing (`listingSuspect`), or on-screen
   * census windows no listed window matches. Suspect *evidence*, not a
   * blocking verdict: the probe's own grace and confirmation rules
   * already decided whether it may block, and this flag never upgrades
   * the answer on its own.
   */
  readonly unobservableModalSuspect: boolean;
  /** Windows the observation itself marked blocking. */
  readonly blockingWindowCount: number;
  /** Degradation notes the probe attached to the snapshot. */
  readonly degraded: readonly string[];
};

/** Structured classification of a failed readiness wait (#444). */
export type ReadinessFailure = {
  /** The readiness phase the wait was in when it failed. */
  readonly phase: string;
  readonly reason: ReadinessReason;
  /** Stable machine-readable code: `modal-blocked:<class>` or the reason. */
  readonly code: string;
  /** One-line human-readable detail. */
  readonly detail: string;
  /** Present only for `modal-blocked`. */
  readonly modal?: ReadinessModal;
  /**
   * One bounded read-only probe observation taken at failure time
   * (#452), when the supervision hook could answer. Carries the census
   * counts the durable document may still be blind to.
   */
  readonly observation?: ReadinessObservation;
};

export class HostUnavailableError extends Error {
  /** Structured readiness classification, when the failure was a launch wait (#444). */
  readonly readiness?: ReadinessFailure;

  constructor(message: string, readiness?: ReadinessFailure) {
    super(message);
    this.name = "HostUnavailableError";
    if (readiness !== undefined) {
      this.readiness = readiness;
    }
  }
}

/**
 * Structured quit-loss evidence (#686): an `app.quit` request was
 * dispatched, its acknowledgement never arrived, and the process this
 * session owned is verified gone (pid *and* start time — the same proof
 * `hostState() === "gone"` gives). The quit's delivery stays `unknown`:
 * the host may have exited because of it or coincidentally, and nothing
 * here claims otherwise. Callers and the trace read this to separate
 * "quit probably landed" from a generic quarantine — it never converts
 * the failure into a success.
 */
export type QuitLoss = {
  /** The `app.quit` request whose result never arrived. */
  readonly requestId: string;
  /** Dispatch happened; whether the quit itself landed is unproven. */
  readonly delivery: "unknown";
  /** The owned target process is verified absent. */
  readonly target: "gone";
};

/**
 * The host was left in a state the recovery quarantined: a blocking window it
 * could not classify, which it did not touch.
 *
 * This is *not* a timeout: the operation was not abandoned by us and must not
 * be sent again. Reporting it as one would invite exactly the retry the
 * recovery policy exists to prevent. The code is the diagnostic the run
 * reports it under.
 */
export class HostQuarantinedError extends Error {
  readonly code = "A8N-SEC-001" as const;
  /**
   * Present only when the quarantined request was `app.quit` and the
   * owned target verified gone (#686); absent for every other quarantine,
   * including ambiguous disappearance (census unreadable, pid reuse
   * ambiguity) where "gone" cannot be proven.
   */
  readonly quitLoss?: QuitLoss;

  constructor(evidence: string, options?: { quitLoss?: QuitLoss }) {
    super(evidence);
    this.name = "HostQuarantinedError";
    if (options?.quitLoss !== undefined) {
      this.quitLoss = options.quitLoss;
    }
  }
}

/**
 * After Effects was started, then the launch failed before ownership was
 * proven — the readiness probe was denied (`-1743`), timed out, or the host
 * never became scriptable.
 *
 * The process is still this run's doing, but it is not this run's to quit:
 * quitting needs the probe's proof. So the identity the transport kept is
 * reported instead, and the outcome is indeterminate. This is deliberately
 * not a timeout: nothing timed out at the caller's request, and re-sending
 * the probe would make the same denied Apple Event again.
 */
export class HostLeftRunningError extends Error {
  readonly code = "A8N-AE-005" as const;
  /** The process this session started and could not prove. */
  readonly launch: PendingLaunch;
  /** Structured readiness classification of the failed wait (#444), when known. */
  readonly readiness?: ReadinessFailure;

  constructor(launch: PendingLaunch, cause: unknown, readiness?: ReadinessFailure) {
    const session = launch.session;
    const where =
      session === null
        ? ""
        : ` in the session of ${session.user ?? `uid ${String(session.uid)}`}` +
          ` (uid ${String(session.uid)}${session.asid === null ? "" : `, asid ${String(session.asid)}`})`;
    const started =
      launch.startedAt === null
        ? ""
        : `, started ${new Date(launch.startedAt).toISOString()}`;
    const aftermath = launch.presentAtLastLookup
      ? "It is still running, and this session cannot prove it may quit it, so it was left running: " +
        "quit it by hand before running again."
      : "It was not found when the process list was last read, so whether it survived is " +
        "unknown; check before running again.";
    super(
      `After Effects was started (pid ${String(launch.pid)}${started}, ${launch.executable}${where}) ` +
        `but did not answer the readiness probe: ${errorMessage(cause)}.` +
        (readiness === undefined ? "" : ` Readiness: ${readiness.code} — ${readiness.detail}.`) +
        ` ${aftermath}`,
      { cause },
    );
    this.name = "HostLeftRunningError";
    this.launch = launch;
    if (readiness !== undefined) {
      this.readiness = readiness;
    }
  }
}

/**
 * A mutation was refused before dispatch because an earlier request's
 * outcome is still UNKNOWN and its declared effect scope covers this
 * operation (#510, spec §UNKNOWNの影響範囲と継続条件). Nothing was sent;
 * the hold releases when the named requests are reconciled or
 * acknowledged, or when the session is rebuilt into a new epoch.
 */
export class UnknownScopeHoldError extends Error {
  readonly code = "A8N-UNK-001" as const;
  /** The effect scopes the held UNKNOWN requests declared. */
  readonly heldScopes: readonly string[];
  /** The UNKNOWN request ids this refusal waits on. */
  readonly requestIds: readonly string[];

  constructor(heldScopes: readonly string[], requestIds: readonly string[], method: string) {
    super(
      `${method} was not sent: ${requestIds.length} earlier request(s) ` +
        `left an UNKNOWN outcome in scope ${heldScopes.join(", ")}, and this ` +
        "operation's effect scope is covered by that hold. Reads may continue; " +
        "reconcile or acknowledge the UNKNOWN request(s), or rebuild the session, " +
        "before mutating again.",
    );
    this.name = "UnknownScopeHoldError";
    this.heldScopes = heldScopes;
    this.requestIds = requestIds;
  }
}

/**
 * A dispatch was refused because an earlier request of THIS session
 * generation timed out and its host-side completion is still unproven
 * (#693): the engine may still be executing that script, and sending
 * anything — read, mutation or quit — could run two scripts against one
 * After Effects at once (the second-script contention class). Nothing
 * was sent; the refusal names the requests to reconcile. Every later call
 * re-checks their result files without contacting the host, so the gate
 * lifts itself the moment a late result lands.
 */
export class TimedOutRequestHoldError extends Error {
  readonly code = "A8N-TMO-001" as const;
  /** The timed-out request ids this refusal waits on. */
  readonly requestIds: readonly string[];

  constructor(requestIds: readonly string[], method: string) {
    super(
      `${method} was not sent: earlier request(s) ${requestIds.join(", ")} ` +
        "timed out and their host-side completion is unproven — the engine " +
        "may still be running them, and a second script against one After " +
        "Effects is the contention this gate exists to prevent. Nothing was " +
        "resent; retry once the late result lands (each call re-checks the " +
        "outbox without contacting the host), or reconcile the session.",
    );
    this.name = "TimedOutRequestHoldError";
    this.requestIds = requestIds;
  }
}

export type DriverOptions = {
  readonly transport: HostTransport;
  /** Directory for request/result files, artifacts, and the trace. */
  readonly sessionRoot: string;
  readonly hostScriptPath?: string;
  readonly trace: TraceRecorder;
  readonly defaultTimeoutMs?: number;
  /**
   * Budget for the `app.quit` request inside `stop()` (#686). The quit is
   * dispatched once and never resent; a host that exits before acking
   * surfaces as a timeout whose recovery then decides. Defaults to 10s;
   * tests shorten it.
   */
  readonly quitTimeoutMs?: number;
  /** Budget for the post-launch readiness probe; a cold AE start is slow. */
  readonly readinessTimeoutMs?: number;
  /**
   * Interval between probe retries while the host is still becoming
   * scriptable (#631). Mainly a test seam; the default suits real launches.
   */
  readonly probeRetryPollMs?: number;
  /**
   * What to do when an operation times out and the host may be blocked by a
   * dialog. Optional; a driver without one reports the timeout as it is.
   */
  readonly recovery?: HostRecovery;
  /**
   * How long to wait for the timed-out request's own result after a recovery.
   * The request may still be running inside After Effects, so the driver
   * waits for it instead of sending it again.
   */
  readonly recoveryGraceMs?: number;
  /**
   * Live supervision report, when a monitor is running for this session
   * (#285). Consulted while a request waits for its result: a blocking
   * phase observed *before* the deadline triggers the same recovery the
   * timeout path would run, so a dialog does not have to burn the whole
   * budget first. The hook only reads; it never presses anything itself.
   */
  readonly supervision?: {
    report(): SupervisionReport | null;
    /**
     * Publish subscription (#507): the monitor fans each accepted document
     * out to subscribers, so a blocking phase reaches a waiting request at
     * publish time instead of the next poll tick. Optional — the poll
     * remains the fallback when no live hook is wired.
     */
    subscribe?(listener: (doc: SupervisionStateDoc) => void): () => void;
    /**
     * Publish a supervision event the monitor's tick cannot produce
     * (#544): a recovery outcome that ends in `quarantined` or
     * `needs-human` is durable state, not only a caller-facing error.
     * Optional — without it the phase stays whatever observation last
     * wrote, exactly as before.
     */
    dispatch?(event: SupervisionEvent): boolean;
  };
  /**
   * Boot supervision hook (#339): invoked by `start()` after the
   * transport's `launch()` has run its process census and before the
   * readiness probe's first ExtendScript, so a startup modal that blocks
   * the probe is observed instead of silent. `start` runs once per
   * `start()` attempt that reaches the probe; `stop` releases whatever
   * `start` acquired when the launch fails. Both must be idempotent, and
   * observation must never break a launch: a hook error is traced, not
   * thrown.
   */
  readonly bootSupervision?: {
    start(): void;
    stop(): void;
    /**
     * The boot monitor's latest durable report, when it can answer (#444).
     * Read-only: the driver consults it to classify a failed readiness
     * wait. Absent means "no observation", never a guessed clean state.
     */
    report?(): SupervisionReport | null;
    /**
     * One bounded read-only probe observation (#452): the driver runs a
     * single `observe()` when a readiness wait fails, because the durable
     * document can be blind inside the probe's startup grace. Never a
     * restarted monitor; absent means "no observation available".
     */
    observe?(): ProbeSnapshot | Promise<ProbeSnapshot | null> | null;
  };
};

export type CallOptions = {
  /** Public operation origin; internal lifecycle recovery has a separate budget. */
  readonly operationStart?: number;
  readonly timeoutMs?: number;
  /** Recorded in the trace but not sent to the host. */
  readonly opName?: string;
  /** Ask the receiving instance to remember this session, or to prove it does. Only on `verifiesDestination` transports. */
  readonly marker?: "adopt" | "require";
  /**
   * Abort the wait as soon as the transport proves the tracked host process
   * is gone (#648). For waits whose only possible answer comes from that
   * process — the readiness probe — spending the rest of the budget on a
   * dead pid reports a timeout for a failure that is already known. Only
   * ever armed where "gone" is a proven absence; transports without a
   * process census never fire it.
   */
  readonly abortOnHostGone?: boolean;
  /** Internal fence immediately before handing quit to the transport. */
  readonly beforeInvoke?: () => void;
};

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Supervision phases where the host is known-or-suspected blocked. While a
 * request waits for its result, observing one of these triggers the same
 * recovery the post-timeout path runs — detection must not wait for the
 * deadline (#285).
 */
const SUPERVISION_WAIT_PHASES: ReadonlySet<SupervisionPhase> = new Set([
  "blocked",
  "recovering",
  "needs-human",
  "quarantined",
]);

/** Minimum interval between supervision report reads inside a result wait. */
const SUPERVISION_POLL_MS = 1_000;

function watchInvoke<T extends "blocked" | "gone">(
  abort: AbortController,
  outcome: T,
  check: () => boolean,
  subscribe?: (notify: () => void) => (() => void) | undefined,
): { readonly fired: Promise<T>; readonly cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    clearTimeout(timer);
    timer = undefined;
    abort.signal.removeEventListener("abort", cancel);
    const release = unsubscribe;
    unsubscribe = undefined;
    try {
      release?.();
    } catch {
      // An observer's cleanup failure must not replace the operation result.
    }
  };
  const fired = new Promise<T>((resolve, reject) => {
    if (abort.signal.aborted) return;
    abort.signal.addEventListener("abort", cancel, { once: true });
    const notify = () => {
      if (cancelled) return;
      cancel();
      resolve(outcome);
      abort.abort();
    };
    const poll = () => {
      if (cancelled) return;
      try {
        if (check()) notify();
        else if (!cancelled) timer = setTimeout(poll, SUPERVISION_POLL_MS);
      } catch (error) {
        cancel();
        reject(error instanceof Error ? error : new Error(errorMessage(error), { cause: error }));
      }
    };
    try {
      unsubscribe = subscribe?.(notify);
      if (cancelled) cancel();
      else timer = setTimeout(poll, SUPERVISION_POLL_MS);
    } catch (error) {
      cancel();
      reject(error instanceof Error ? error : new Error(errorMessage(error), { cause: error }));
    }
  });
  return { fired, cancel };
}

// Leave time for the mandatory settlement write and caller notification.
// Never spend the entire budget on the host, even when it ignores abort.
export function waitCutoff(start: number, budget: number): number {
  // A loaded Windows runner can lose two scheduler ticks before settlement.
  const reserve = process.platform === "win32" ? 50 : 10;
  return start + budget - Math.min(reserve, budget / 50);
}

export function armInvocation(cutoff: number, expire: () => void): () => void {
  // Windows timers can wake a full scheduler tick late. Yield to I/O in the
  // last tick rather than rounding another timeout up or blocking the loop.
  const lead = process.platform === "win32" ? 16 : 1;
  let pending: NodeJS.Immediate | undefined;
  const check = () => {
    if (performance.now() >= cutoff) expire();
    else pending = setImmediate(check);
  };
  const timer = setTimeout(check, Math.max(0, cutoff - performance.now() - lead));
  return () => {
    clearTimeout(timer);
    if (pending) clearImmediate(pending);
  };
}
/**
 * Interval between readiness probe retries when delivery fails transiently
 * (#631). Short enough that a cold-starting host is caught soon after its
 * Apple Event interface registers, long enough not to flood it.
 */
const PROBE_RETRY_POLL_MS = 2_000;
/**
 * Apple Event delivery failures that mean "the target process is there but
 * not scriptable yet" on a cold start (#631): `-600` (application isn't
 * running — seen while the process exists but has not registered with
 * Apple Events) and `-609` (connection is invalid — the event interface is
 * not up, or the target is mid-launch). The numeric markers are stable
 * across locales; the message text around them is not (observed Japanese
 * on AE 27.0: 「接続が無効です。 (-609)」). Anything else — a denial
 * (-1743), a script error, a missing file — is a real refusal and is never
 * retried, because the same event would be refused again.
 */
const TRANSIENT_DELIVERY_ERROR = /\(-60[09]\)/;

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** What waiting for the original request after a recovery found. */
type RecoveryWait =
  | { kind: "resolved"; value: unknown }
  | {
      kind: "answered";
      error: Error;
      detail: { args: Record<string, unknown>; error: { name: string; message: string } };
    }
  | {
      kind: "unresolved";
      sawWindow: boolean;
      /** The anomaly the unresolved wait classified (#342). */
      anomaly?: AnomalyKind;
    };

/**
 * The settled outcome of one call: the value to return or the error to
 * throw, with the trace detail already chosen. `#call` writes the single
 * trace row from this, so every path — success, host error, transport
 * error, timeout, recovery — records exactly once.
 */
type SettledCall =
  | { readonly status: "ok"; readonly value: unknown; readonly detail: Record<string, unknown> }
  | {
      readonly status: "error" | "timeout";
      readonly error: unknown;
      readonly detail: Record<string, unknown>;
    };

export class AeDriver {
  readonly #transport: HostTransport;
  readonly #paths: SessionPaths;
  readonly #hostScriptPath: string;
  /** The copy of the host script that AE is pointed at; see bootstrap.stageHostScript. */
  readonly #stagedHostScriptPath: string;
  readonly #trace: TraceRecorder;
  readonly #defaultTimeoutMs: number;
  readonly #quitTimeoutMs: number;
  readonly #readinessTimeoutMs: number;
  readonly #probeRetryPollMs: number;
  readonly #recovery: HostRecovery | undefined;
  readonly #recoveryGraceMs: number;
  readonly #supervision:
    | {
        report(): SupervisionReport | null;
        subscribe?(listener: (doc: SupervisionStateDoc) => void): () => void;
        dispatch?(event: SupervisionEvent): boolean;
      }
    | undefined;
  readonly #bootSupervision:
    | {
        start(): void;
        stop(): void;
        report?(): SupervisionReport | null;
        observe?(): ProbeSnapshot | Promise<ProbeSnapshot | null> | null;
      }
    | undefined;
  /** The request currently inside `#settle`, for supervision's pending list. */
  #inFlight: { readonly id: string; readonly method: string; readonly since: string } | null = null;
  /**
   * The execution store handle (#507): this driver's durable record of
   * every dispatched request, joined to the observation store by epoch.
   */
  readonly #execution: ExecutionRequestStore;
  #started = false;
  #closed = false;
  /**
   * A host this driver started but never proved. Kept so a second `start()`
   * on the same driver does not send the probe again: the first one was
   * denied or unanswered, and repeating it would only repeat that.
   */
  #leftRunning: { readonly launch: PendingLaunch; readonly cause: unknown } | null = null;
  /** When the driver was built; host evidence is "during the session" from here. */
  readonly #constructedAt = Date.now();
  /** Random per driver; what the host remembers to tell "my instance" from another. */
  readonly #sessionId = randomUUID();

  constructor(options: DriverOptions) {
    this.#transport = options.transport;
    this.#paths = createSessionPaths(options.sessionRoot);
    this.#hostScriptPath = options.hostScriptPath ?? DEFAULT_HOST_SCRIPT;
    this.#trace = options.trace;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#quitTimeoutMs = options.quitTimeoutMs ?? 10_000;
    // A cold After Effects start is slow. Sharing the per-operation budget with
    // the probe would report a healthy-but-slow host as a broken install.
    this.#readinessTimeoutMs = options.readinessTimeoutMs ?? READINESS_TIMEOUT_MS;
    this.#probeRetryPollMs = options.probeRetryPollMs ?? PROBE_RETRY_POLL_MS;
    this.#recovery = options.recovery;
    this.#recoveryGraceMs = options.recoveryGraceMs ?? 60_000;
    this.#supervision = options.supervision;
    this.#bootSupervision = options.bootSupervision;

    if (!existsSync(this.#hostScriptPath)) {
      throw new HostUnavailableError(`host script not found: ${this.#hostScriptPath}`);
    }
    // AE decides whether it may run a script from where the script sits, so
    // every file AE is pointed at lives in one folder of this session, under
    // stable names. A person approves that folder once and every later call
    // runs without another approval.
    this.#stagedHostScriptPath = stageHostScript(this.#paths.staging, this.#hostScriptPath);
    this.#execution = new ExecutionRequestStore(this.#paths.root, {
      epoch: this.#sessionId,
    });
    writeSessionManifest(this.#paths, {
      transport: options.transport.kind,
      hostScript: this.#hostScriptPath,
      stagedHostScript: this.#stagedHostScriptPath,
      pid: process.pid,
    });
  }

  get sessionRoot(): string {
    return this.#paths.root;
  }

  get artifactsDir(): string {
    return this.#paths.artifacts;
  }

  get transportKind(): string {
    return this.#transport.kind;
  }

  /**
   * The session marker id this driver stamps on bridge envelopes (#380:
   * the evidence index's `session.sessionId`). Internal correlation id —
   * not a host identity.
   */
  get sessionId(): string {
    return this.#sessionId;
  }

  /**
   * The owned After Effects process and GUI session this driver's transport
   * attests, for recovery authorization (ae-devtools #55). Only the script
   * transport can name its target; every other transport — and any state
   * where the pid or session cannot be proven — returns null. Callers must
   * treat null as "no attested target", never substitute a pid found by
   * other means.
   */
  recoveryTarget(): { pid: number; session: MacSession } | null {
    const transport = this.#transport;
    if (!(transport instanceof ScriptInvocationTransport)) {
      return null;
    }
    const pid = transport.recoveryTargetPid();
    const session = transport.targetSession;
    if (pid === null || session === null) {
      return null;
    }
    return { pid, session };
  }

  /**
   * The GUI-observation target for sessions that cannot name an owned
   * recovery target — today only attach-only script sessions (#598).
   * Read-only by contract: callers must use this for observation such
   * as `guiState`, never for recovery or mutation authorization, which
   * stays on `recoveryTarget()`. Same fail-closed rule: null means no
   * attested target.
   */
  observationTarget(): { pid: number; session: MacSession } | null {
    const transport = this.#transport;
    if (!(transport instanceof ScriptInvocationTransport)) {
      return null;
    }
    const pid = transport.observationTargetPid();
    const session = transport.targetSession;
    if (pid === null || session === null) {
      return null;
    }
    return { pid, session };
  }

  /**
   * The script-invocation transport, when this session uses one — the only
   * transport that can deliver the dispatcher activation script to a host
   * it owns (`AfterFX.exe -r`, issue #276). Null for every other
   * transport; callers must treat null as "this session cannot activate a
   * dispatcher", never substitute another delivery path.
   */
  scriptTransport(): ScriptInvocationTransport | null {
    return this.#transport instanceof ScriptInvocationTransport ? this.#transport : null;
  }

  /**
   * Writes the spawn-phase provenance record (#458) for the process the
   * transport reported it started but has not yet proven. The record is
   * the same driver-authored evidence the ready-phase write leaves —
   * pid, pinned start identity, executable — distinguished only by
   * `phase: "spawned"`, so consumers can tell "we spawned this" from
   * "the probe proved this". It is evidence, never authority: terminate
   * still re-proves pid+start identity and the no-sibling rule against a
   * live census before any signal, and a null start time stays
   * ambiguous there. A write failure is traced and swallowed — provenance
   * must never fail a launch that is still in progress.
   */
  #recordSpawnProvenance(pending: PendingLaunch): void {
    try {
      recordLaunchProvenance(this.#paths.root, {
        transport: this.#transport.kind,
        phase: "spawned",
        host: {
          pid: pending.pid,
          startedAt: pending.startedAt,
          executable: pending.executable,
        },
      });
      this.#record("session.provenance", "ok", 0, {
        result: { phase: "spawned", pid: pending.pid },
      });
    } catch (error) {
      this.#record("session.provenance", "error", 0, {
        error: { name: nameOf(error), message: errorMessage(error) },
      });
    }
  }

  /**
   * Launch the host and prove it answers before returning. Without the probe,
   * every later call fails identically and the trace cannot tell "AE never
   * started" from "AE rejected this operation".
   */
  async start(): Promise<{ version: string; build?: string }> {
    const probeStart = performance.now();
    const probeDeadline = probeStart + this.#readinessTimeoutMs;
    let spawned: PendingLaunch | null = null;
    if (this.#started) {
      throw new Error("driver already started");
    }
    const left = this.#leftRunning;
    if (left !== null) {
      // Nothing is re-sent: the previous launch already started a process
      // that never answered, and the same Apple Event would be denied again.
      throw new HostLeftRunningError(left.launch, left.cause);
    }
    const began = Date.now();
    // Readiness phase instrumentation (#444): every wait `start()` performs
    // lands here as a named step, and the whole list rides the
    // `session.launch` trace row's `stepTimings` — success and failure
    // alike — so the attempt ledger and `scripts/verify/acceptance-metrics.js` can
    // name the phase that spent (or failed) the budget. Transport
    // sub-phases (`process-census`, `pid-observe`, …) are folded in after
    // `process-spawn`.
    const readiness: TraceStepTiming[] = [];
    /** The phase the wait is currently in; the failure classifier reads it. */
    let readinessPhase = "process-spawn";
    /**
     * Launch-side AppStates sweep audit lines (#477), read from the
     * transport after `launch()` — including when it threw, since the
     * sweep runs inside it. Empty for every non-script transport.
     */
    const appStateSweep = (): Readonly<Record<string, unknown>> => {
      if (!(this.#transport instanceof ScriptInvocationTransport)) {
        return {};
      }
      const lines = this.#transport.appStateSweepLines();
      return lines.length === 0 ? {} : { appStateSweep: [...lines] };
    };
    const timeReadinessPhase = async <T>(
      stepId: "process-spawn" | "scriptable-wait" | "extendscript-response" | "handshake",
      fn: () => T | Promise<T>,
    ): Promise<T> => {
      const started = Date.now();
      const startedAt = new Date(started).toISOString();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = () => new TimeoutError("session.launch", this.#readinessTimeoutMs,
        "unknown", Math.ceil(performance.now() - probeStart), undefined,
        stepId === "extendscript-response" ? "response" : stepId);
      try {
        const remaining = probeDeadline - performance.now();
        if (remaining <= 0) throw expired();
        // The bridge already has its own deadline and must settle UNKNOWN
        // before control returns. A stalled launch has no such timer.
        const value = stepId === "extendscript-response" ? await fn() : await Promise.race([
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(expired()), Math.ceil(remaining));
          }),
          fn(),
        ]);
        if (performance.now() >= probeDeadline) throw expired();
        readiness.push({ stepId, startedAt, durationMs: Date.now() - started });
        return value;
      } catch (error) {
        readiness.push({
          stepId,
          startedAt,
          durationMs: Date.now() - started,
          actual: { error: nameOf(error) },
        });
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await timeReadinessPhase("process-spawn", () => this.#transport.launch());
      for (const phase of this.#transport.launchPhases?.() ?? []) {
        readiness.push({
          stepId: phase.stepId,
          startedAt: phase.startedAt,
          durationMs: phase.durationMs,
        });
      }
      // Spawn provenance (#458): the transport may already know exactly
      // which process it started even though the readiness probe has not
      // answered. Recording it now — phase "spawned" — gives `terminate`
      // a driver-authored record it can re-prove live (pid + pinned start
      // identity, no siblings), so a host that never becomes scriptable —
      // a modal-blocked BirthPrefs launch, a denied Apple Event — is not
      // unkillable through every public path. `pendingLaunch()` is null
      // for attached/adopted hosts and whenever the session started
      // nothing, so no record ever names a process this driver did not
      // spawn. A write failure must not fail the launch.
      spawned = this.#transport.pendingLaunch?.() ?? null;
      if (spawned !== null) {
        this.#recordSpawnProvenance(spawned);
      }
      // Boot supervision (#339): launch() has already run the transport's
      // process census, so the spawned or selected pid is attributable
      // before the probe's first ExtendScript response. Observation is
      // best-effort here — a hook that cannot prove a target does nothing,
      // and a hook that fails must not fail the launch.
      try {
        this.#bootSupervision?.start();
      } catch (error) {
        this.#record("session.supervision", "error", 0, {
          error: { name: nameOf(error), message: errorMessage(error) },
        });
      }
      const awaitScriptable = this.#transport.awaitScriptable?.bind(this.#transport);
      if (awaitScriptable !== undefined) {
        readinessPhase = "scriptable-wait";
        const scriptable = await timeReadinessPhase("scriptable-wait", () =>
          awaitScriptable(Math.max(0, probeDeadline - performance.now())),
        );
        if (!scriptable) {
          const failure = await this.#classifyReadiness(readinessPhase, null, true, probeDeadline);
          throw new HostUnavailableError(
            `After Effects did not become ready to run scripts within ${this.#readinessTimeoutMs}ms ` +
              `— readiness ${failure.code}: ${failure.detail}; no script was sent`,
            failure,
          );
        }
      } else {
        // Uniform phase shape for transports with no scriptable wait (the
        // fake, the dispatcher): the phase is recorded as skipped rather
        // than silently absent, so per-phase bounds never guess.
        readiness.push({
          stepId: "scriptable-wait",
          startedAt: new Date().toISOString(),
          durationMs: 0,
          actual: { skipped: "transport has no awaitScriptable" },
        });
      }
      // The probe and the teardown quit are lifecycle detail, not operations
      // the caller issued; naming them keeps the trace readable without
      // dropping the record.
      readinessPhase = "extendscript-response";
      // Probe retry (#631): a cold-starting host's Apple Event interface
      // registers after the scripting plugin image is already mapped, so
      // the first DoScriptFile can be refused with -600/-609 while the
      // process is alive and progressing. That class is retried inside the
      // remaining readiness budget — the refusal is transient by
      // construction — while a host proven gone stops the wait immediately
      // (a crash is not cured by waiting) and any other error is a real
      // refusal the same event would meet again. Every attempt lands in
      // the step timings, and each retry decision records the host state
      // it was made from, so a failed wait distinguishes "process gone"
      // from "alive but never scriptable" without guessing.
      let info: { version: string; build?: string } | null = null;
      let probeAttempt = 0;
      while (info === null) {
        const operationStart = performance.now();
        if (operationStart >= probeDeadline) {
          throw new HostUnavailableError("readiness budget exhausted before probe dispatch");
        }
        probeAttempt += 1;
        try {
          info = (await timeReadinessPhase("extendscript-response", () =>
            this.#call("app.info", {}, {
              operationStart,
              timeoutMs: probeDeadline - operationStart,
              opName: "session.probe",
              // #648: a spawned host that dies mid-probe must not burn the
              // remaining readiness budget — the answer is already known.
              abortOnHostGone: true,
              ...(this.#transport.verifiesDestination === true ? { marker: "adopt" as const } : {}),
            }),
          )) as {
            version: string;
            build?: string;
          };
        } catch (error) {
          const transient =
            error instanceof ScriptInvocationError &&
            (TRANSIENT_DELIVERY_ERROR.test(error.stderr) ||
              TRANSIENT_DELIVERY_ERROR.test(error.message));
          if (!transient || performance.now() >= probeDeadline) throw error;
          const hostState = this.#transport.hostState?.() ?? "unknown";
          if (hostState === "gone" || performance.now() >= probeDeadline) {
            throw error;
          }
          readiness.push({
            stepId: "extendscript-response-retry",
            startedAt: new Date().toISOString(),
            durationMs: 0,
            actual: {
              attempt: probeAttempt,
              hostState,
              error: nameOf(error),
            },
          });
          await sleep(Math.min(this.#probeRetryPollMs, probeDeadline - performance.now()));
        }
      }
      readinessPhase = "handshake";
      await timeReadinessPhase("handshake", () => {
        this.#started = true;
        this.#transport.confirmLaunched?.();
        // Provenance is written only for a host this session proved it owns —
        // owned by launch or by adoption alike. It is evidence for a later
        // `resume`, never authority: the record is re-checked live on use.
        // A write failure must not fail a session that is already usable.
        const ownedProcess = this.#transport.ownedProcess?.() ?? null;
        if (this.ownership().kind === "owned" && ownedProcess !== null) {
          try {
            recordLaunchProvenance(this.#paths.root, {
              transport: this.#transport.kind,
              host: ownedProcess,
            });
          } catch (error) {
            this.#record("session.provenance", "error", 0, {
              error: { name: nameOf(error), message: errorMessage(error) },
            });
          }
        }
      });
      // Readiness decomposition (#508): the launch result names which of
      // the five stages proved what, on which delivery path. GUI
      // observation is recorded `not-required` — no window appearance is
      // a launch gate; supervision observes independently.
      const readinessReport = this.#readinessStages(readiness, null);
      this.#record("session.launch", "ok", Date.now() - began, {
        args: { transport: this.#transport.kind },
        result: {
          ...info,
          ownership: this.ownership(),
          ...appStateSweep(),
          readinessPath: readinessReport.path,
          readinessStages: readinessReport.stages,
        },
        stepTimings: readiness,
      });
      return info;
    } catch (error) {
      // Readiness classification (#444) runs before the boot monitor is
      // released: its durable report is the evidence a failed wait is
      // classified from, and `stop()` drops the reader's reference to it.
      // Observation only — nothing here presses a window.
      const readinessFailure =
        error instanceof HostUnavailableError && error.readiness !== undefined
          ? error.readiness
          : await this.#classifyReadiness(
              readinessPhase,
              error,
              error instanceof TimeoutError,
              probeDeadline,
            );
      // Whatever the boot hook started observes a launch that failed;
      // release it. The durable document it published stays behind —
      // readers see the last proven state and then monitor-lost, which is
      // the honest answer. A stop failure must not mask the launch error.
      try {
        this.#bootSupervision?.stop();
      } catch {
        // Observation teardown never replaces the launch's own failure.
      }
      // A launch can fail after the host process appeared: the Apple Event
      // that carries the probe is denied, or the host never becomes
      // scriptable. The process is then this run's doing but unowned — it is
      // never quit on the strength of provenance, and the run must not drop
      // the one thing that names it.
      //
      // The failed wait is named — a supervision-observed modal
      // (`modal-blocked:<class>`), a host that was never proven present
      // (`still-launching`), an actively refused probe (`probe-failure`),
      // or a silent-but-present host (`timeout`).
      // `TimeoutError` is itself proof the deadline is gone — `expired()`
      // only exists past `probeDeadline` — so it must not re-roll the
      // clock: libuv's timer and `performance.now()` are independent
      // clocks, and a second read microseconds later can still land a
      // hair *before* the deadline, which would query `pendingLaunch()`
      // on a path the test contract (and the deadline semantics) say is
      // already settled (#699).
      const deadlineExhausted =
        error instanceof TimeoutError || performance.now() >= probeDeadline;
      const pending = deadlineExhausted
        ? spawned
        : this.#transport.pendingLaunch?.() ?? null;
      const failedStages = this.#readinessStages(readiness, readinessPhase, pending !== null);
      const detail = {
        args: { transport: this.#transport.kind },
        error: { name: nameOf(error), message: errorMessage(error) },
        result: {
          readiness: readinessFailure,
          readinessPath: failedStages.path,
          readinessStages: failedStages.stages,
          ...appStateSweep(),
        },
        stepTimings: readiness,
      };
      if (pending === null) {
        this.#record("session.launch", "error", Date.now() - began, detail);
        throw error;
      }
      // The launch failed — possibly inside `transport.launch()` itself,
      // before the post-spawn write above could run. The pending record is
      // still the driver-authored spawn evidence terminate needs (#458);
      // writing it here covers that path too. Idempotent when the earlier
      // write already landed.
      this.#recordSpawnProvenance(pending);
      this.#leftRunning = { launch: pending, cause: error };
      const leftRunning = new HostLeftRunningError(pending, error, readinessFailure);
      this.#record("session.launch", "error", Date.now() - began, {
        ...detail,
        result: {
          readiness: readinessFailure,
          pendingLaunch: {
            pid: pending.pid,
            startedAt: pending.startedAt,
            executable: pending.executable,
            presentAtLastLookup: pending.presentAtLastLookup,
            sessionUid: pending.session?.uid ?? null,
            sessionUser: pending.session?.user ?? null,
            sessionAsid: pending.session?.asid ?? null,
          },
          ownership: this.ownership(),
        },
      });
      throw leftRunning;
    }
  }

  /**
   * Classifies a failed readiness wait (#444). Observation only — the
   * supervision report is read, never acted on: a `human-required` or
   * unclassified window is recorded in `modal` and left for a human, the
   * same contract the post-launch recovery path follows.
   *
   * The report consulted is the boot monitor's when one is running — it is
   * the observer that exists during `start()`; the post-probe monitor is
   * the fallback. A report that cannot answer (absent, unavailable,
   * corrupt) is skipped, never treated as a clean screen.
   *
   * The durable document can be blind during the probe's startup grace
   * (#452): an AX-invisible modal — the BirthPrefs shape from the #436 RC
   * run — produces no blocking window there, so the wait classified as a
   * bare `timeout`. When the boot hook can answer, ONE bounded read-only
   * `observe()` runs here and its census/AX evidence rides the failure
   * as `observation`, so "alive but screen-unusable" is structurally
   * distinguishable from a plain silent host. The observation is
   * evidence, never a new verdict: a census-positive/AX-empty snapshot
   * inside grace stays `timeout` with the suspect flagged, exactly the
   * degraded-not-blocking posture the probe itself takes.
   */
  async #classifyReadiness(
    phase: string,
    cause: unknown,
    timedOut: boolean,
    deadline: number,
  ): Promise<ReadinessFailure> {
    const exhausted: ReadinessFailure = {
      phase, reason: "timeout", code: "timeout",
      detail: "readiness deadline exhausted; live host state and closure unverified",
    };
    if (performance.now() >= deadline) return exhausted;
    try {
      const report =
        this.#bootSupervision?.report?.() ?? this.#supervision?.report() ?? null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const observation = await Promise.race([
        new Promise<undefined>(resolve => {
          timer = setTimeout(() => resolve(undefined), Math.ceil(deadline - performance.now()));
        }),
        this.#readinessObservation(),
      ]).finally(() => clearTimeout(timer));
      if (performance.now() >= deadline) return exhausted;
      const attach = (failure: ReadinessFailure): ReadinessFailure =>
        observation === undefined ? failure : { ...failure, observation };
      if (report?.status === "observed") {
        const blocking = (report.doc.blocking?.windows ?? []).filter(
          (window) => window.blocking,
        );
        if (blocking.length > 0) {
          const modal = this.#primaryBlockingWindow(blocking);
          const dialogClass = modal.dialogClass ?? "unclassified";
          const summary = modal.content?.summary ?? "";
          return attach({
            phase,
            reason: "modal-blocked",
            code: `modal-blocked:${dialogClass}`,
            detail:
              `${blocking.length} blocking window(s) observed` +
              (summary.length > 0
                ? `: ${summary}`
                : modal.dialogClass === null
                  ? " (no measured dialog class matched)"
                  : ""),
            modal: {
              dialogClass: modal.dialogClass,
              tier: modal.tier,
              code: modal.code,
              title: modal.title,
              host: report.doc.blocking?.host ?? "unknown",
            },
          });
        }
      }
      const state = this.#transport.hostState?.();
      const pending = this.#transport.pendingLaunch?.() ?? null;
      const gone =
        state === "gone" || (pending !== null && !pending.presentAtLastLookup);
      const present = state === "alive" || pending?.presentAtLastLookup === true;
      if (gone) {
        return attach({
          phase,
          reason: "probe-failure",
          code: "probe-failure",
          detail:
            "the After Effects process is gone" +
            (pending === null ? "" : ` (pid ${String(pending.pid)})`) +
            " before it became ready",
        });
      }
      if (timedOut) {
        return attach(
          present
            ? {
                phase,
                reason: "timeout",
                code: "timeout",
                detail:
                  "the host process is present but never answered within the readiness " +
                  "budget" +
                  this.#timeoutSuspectNote(observation),
              }
            : {
                phase,
                reason: "still-launching",
                code: "still-launching",
                detail:
                  "no After Effects process could be proven within the readiness " +
                  `budget (host state: ${state ?? "unknown"})`,
              },
        );
      }
      return attach({
        phase,
        reason: "probe-failure",
        code: "probe-failure",
        detail:
          cause === null || cause === undefined
            ? "the readiness probe failed"
            : errorMessage(cause),
      });
    } catch {
      // Classification is evidence, never a new failure mode: if even the
      // observation path breaks, the wait's own outcome still stands.
      return {
        phase,
        reason: timedOut ? "timeout" : "probe-failure",
        code: timedOut ? "timeout" : "probe-failure",
        detail: "readiness classification itself failed; the wait outcome stands",
      };
    }
  }

  /**
   * The one bounded read-only observation a failed readiness wait is
   * allowed (#452): a single `observe()` through the boot supervision
   * hook — the same probe the monitor ticks with, never a restarted
   * monitor. Returns undefined when no hook exists or it cannot answer;
   * the failure then simply carries no `observation`, which is the
   * honest "unproven".
   */
  async #readinessObservation(): Promise<ReadinessObservation | undefined> {
    const hook = this.#bootSupervision;
    if (hook?.observe === undefined) {
      return undefined;
    }
    let snapshot: ProbeSnapshot | null;
    try {
      snapshot = await hook.observe();
    } catch {
      return undefined;
    }
    if (snapshot === null) {
      return undefined;
    }
    if (!snapshot.ok) {
      return {
        probeError: snapshot.reason,
        census: null,
        unobservableModalSuspect: false,
        blockingWindowCount: 0,
        degraded: [],
      };
    }
    const census = snapshot.census ?? null;
    return {
      census,
      unobservableModalSuspect:
        census !== null &&
        census.available &&
        (census.listingSuspect || census.unaccountedWindowCount > 0),
      blockingWindowCount: snapshot.windows.filter((window) => window.blocking).length,
      degraded: snapshot.degraded ?? [],
    };
  }

  /**
   * The `timeout` detail's census clause (#452): when the one-shot
   * observation saw windows the accessibility listing cannot account
   * for, the detail names the counts — the difference between "alive
   * but silent" and "alive, screen unusable to AX" is now in the error,
   * not just implied. Suspect evidence stays suspect: the note says
   * "consistent with", never "is".
   */
  #timeoutSuspectNote(observation: ReadinessObservation | undefined): string {
    const census = observation?.census ?? null;
    if (
      observation?.unobservableModalSuspect !== true ||
      census === null ||
      !census.available
    ) {
      return "; a modal invisible to the accessibility layer cannot be ruled out";
    }
    return (
      `; the window census reports ${census.windowCount} window(s) for the pid ` +
      `(${census.onScreenCount} on-screen) that the accessibility listing cannot ` +
      "account for — consistent with an AX-invisible modal, still unproven"
    );
  }

  /**
   * The window a `modal-blocked` classification names: a classified
   * human-required window first (it is the one a human must see), then any
   * classified window, then the first observed. Observation order is never
   * evidence of severity, so the pick is by tier, not by position.
   */
  #primaryBlockingWindow(windows: readonly SupervisionWindow[]): SupervisionWindow {
    const rank = (window: SupervisionWindow): number => {
      if (window.dialogClass === null) {
        return 3;
      }
      if (window.tier === "human-required") {
        return 0;
      }
      if (window.tier === "unknown") {
        return 1;
      }
      return 2;
    };
    return [...windows].sort((a, b) => rank(a) - rank(b))[0] ?? windows[0]!;
  }

  /** Who owns the host process right now; see `HostOwnership`. */
  ownership(): HostOwnership {
    return this.#transport.ownership?.() ?? {
      kind: "unknown",
      evidence: `transport ${this.#transport.kind} reports no ownership`,
    };
  }

  /**
   * What the transport can attest about where the host runs, merged over
   * the individual optional hooks so a transport that only implements
   * `hostPid()`/`ownedProcess()` still reports them. Every field is
   * evidence or null/"unknown" — the capability handshake (#102) must
   * never have to guess.
   */
  hostAttestation(): HostAttestation {
    const attested = this.#transport.attestation?.() ?? {};
    const ownedProcess: OwnedProcess | null =
      attested.ownedProcess !== undefined
        ? attested.ownedProcess
        : (this.#transport.ownedProcess?.() ?? null);
    return {
      pid: attested.pid !== undefined ? attested.pid : (this.#transport.hostPid?.() ?? null),
      ownedProcess,
      platform: attested.platform ?? null,
      executionMode: attested.executionMode ?? "unknown",
      sessionUid: attested.sessionUid ?? null,
      sessionAsid: attested.sessionAsid ?? null,
      sessionUser: attested.sessionUser ?? null,
      requiresGuiDelivery: attested.requiresGuiDelivery ?? null,
      refusesConsoleTarget: attested.refusesConsoleTarget ?? null,
      targetInstance: attested.targetInstance ?? null,
    };
  }

  /**
   * Collects host-side evidence for this session — crash reports, host logs
   * touched while it ran, and the trace — into `<artifactsDir>/diagnostics/`
   * and returns the report. Read-only with respect to After Effects: files
   * are copied, never moved, and nothing leaves the machine.
   *
   * Safe to call at any time, including after `stop` failed: it reports what
   * it could find and says in `notes` what it could not.
   *
   * `options` overrides where evidence is looked for — tests and tooling
   * pass a fake `homeDir` or `sources` so the real user directories are
   * never scanned.
   */
  diagnostics(options: DiagnosticsOptions = {}): SessionDiagnostics {
    return collectSessionDiagnostics({
      sessionRoot: this.#paths.root,
      artifactsDir: this.#paths.artifacts,
      tracePath: this.#paths.trace,
      host: {
        state: this.#transport.hostState?.() ?? "unknown",
        ownership: this.ownership(),
        pid: this.#transport.hostPid?.() ?? null,
        transport: this.#transport.kind,
      },
      since: this.#constructedAt,
      ...(options.sources !== undefined ? { sources: options.sources } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    });
  }

  /**
   * Ends the session. Quits After Effects only when this session owns it
   * *now* — started it, and it is still that process. An attached or
   * unidentified host is left running, untouched.
   *
   * Quitting never discards unsaved changes unless `unsavedChanges` is
   * "discard": the host refuses with UnsavedChangesError, and the session
   * stays open so the caller can decide.
   */
  async stop(options: StopOptions = {}, budget?: StopDeadline, onQuit?: () => void): Promise<StopResult> {
    if (this.#closed) {
      return { quit: false, ownership: this.ownership(), reason: "already closed" };
    }
    budget?.check();
    const began = Date.now();
    const ownership = this.ownership();
    const connection = budget === undefined ? undefined : { signal: budget.signal, deadline: budget.deadline };
    try {
      let result: StopResult;
      const left = this.#leftRunning;
      if (!this.#started) {
        // A failed launch is not "never started": a process this session
        // started may still be running, and it is named so a human can find
        // it. Nothing is quit — ownership was never proven.
        result =
          left === null
            ? { quit: false, ownership, reason: "never started" }
            : {
                quit: false,
                ownership,
                reason:
                  `the After Effects this session started (pid ${String(left.launch.pid)}) never answered ` +
                  "the readiness probe, so it is not this session's to quit; it was left running",
              };
      } else if (ownership.kind !== "owned") {
        budget?.check();
        await this.#transport.disconnect?.(connection);
        budget?.check();
        result = { quit: false, ownership, reason: `not quitting a host this session does not own (${ownership.evidence})` };
      } else {
        budget?.check();
        const quitStart = performance.now();
        await this.#call(
          "app.quit",
          { discardUnsavedChanges: options.unsavedChanges === "discard" },
          {
            ...(budget === undefined ? { timeoutMs: this.#quitTimeoutMs } : {
              operationStart: quitStart,
              timeoutMs: Math.min(this.#quitTimeoutMs, budget.deadline - quitStart),
            }),
            opName: "session.quit",
            beforeInvoke: () => {
              budget?.check();
              onQuit?.();
            },
            ...(this.#transport.verifiesDestination === true ? { marker: "require" as const } : {}),
          },
        );
        try {
          budget?.check();
          if (connection === undefined) await this.#transport.close();
          else await this.#transport.close(connection);
          budget?.check();
        } catch (closeError) {
          if (budget !== undefined || !(closeError instanceof HostQuitTimeoutError)) {
            throw closeError;
          }
          // #481: app.quit was posted but the host stayed up past the exit
          // budget — on the real host a modal dialog (e.g. the project
          // conversion notice) holds the quit open indefinitely. Give the
          // measured recovery one bounded attempt: it only presses a
          // taxonomy-verified safe button, and an unclassified or
          // human-only window leaves everything untouched. When a blocker
          // was dismissed, the quit it was holding gets a bounded grace
          // to land. Anything unresolved keeps the original timeout, which
          // the session layer enriches with a GUI observation.
          const dismissed = await this.#dismissQuitBlocker();
          if (!dismissed || !(await this.#waitForHostExit())) {
            throw closeError;
          }
        }
        result = { quit: true, ownership };
        // The recorded host is gone; leaving the provenance file would only
        // ever read as a stale record. Best-effort: the quit already happened.
        try {
          clearLaunchProvenance(this.#paths.root);
        } catch {
          // Provenance is advisory; a leftover file fails closed on resume.
        }
      }
      this.#closed = true;
      this.#record("session.close", "ok", Date.now() - began, {
        result: { quit: result.quit, ownership: result.ownership.kind, ...(result.reason === undefined ? {} : { reason: result.reason }) },
      });
      return result;
    } catch (error) {
      // Unsaved changes are a decision for the caller, not a dead session.
      const refused = error instanceof HostError && error.name === "UnsavedChangesError";
      if (error instanceof HostError && error.name === "SessionMismatch") {
        // The quit reached an instance that never answered this session's probe,
        // and did nothing. Not an error in the caller's terms: the AE this
        // session owns is simply still running, and nothing else was touched.
        this.#closed = true;
        const result: StopResult = {
          quit: false,
          ownership: this.ownership(),
          reason: `quit refused: it reached a different After Effects instance than the one that answered this session (${error.message})`,
        };
        this.#record("session.close", "ok", Date.now() - began, {
          result: { quit: false, ownership: result.ownership.kind, reason: result.reason ?? "" },
        });
        return result;
      }
      // The trace row lands first so the diagnostics bundle collected below
      // contains the close failure that triggered it.
      this.#record("session.close", "error", Date.now() - began, {
        error: errorRecord(error),
      });
      if (!refused) {
        this.#closed = true;
        // An end that is not a clean quit is exactly when host-side evidence
        // matters. Collection is best-effort: it writes only inside this
        // session's artifact directory and must never mask the real error.
        if (budget === undefined) {
          try {
            this.diagnostics();
          } catch {
            // The report is a convenience; the close error is the answer.
          }
        }
      }
      throw error;
    }
  }

  abandonClose(): void {
    this.#closed = true;
  }

  /**
   * One bounded recovery attempt against whatever is holding a quit that
   * already timed out (#481). The attempt goes through the same
   * measured-class path an operation timeout uses — it presses only a
   * taxonomy-verified safe button, quarantines on an unknown window, and
   * refuses on a human-only one. Its trace/evidence rows land under
   * `session.recover` exactly like an in-call recovery.
   */
  async #dismissQuitBlocker(): Promise<boolean> {
    if (this.#recovery === undefined) {
      return false;
    }
    const attempt = await this.#tryRecovery(nextRequestId(), "session.quit", 10_000);
    return attempt.kind === "recovered";
  }

  /**
   * Bounded wait for the exit `app.quit` was already posted for, after a
   * quit-blocking dialog was dismissed (#481). `hostState` proves the
   * recorded process — pid *and* start time — is gone; "unknown" keeps
   * waiting until the deadline rather than claiming an exit it cannot see.
   */
  async #waitForHostExit(): Promise<boolean> {
    const deadline = Date.now() + this.#recoveryGraceMs;
    for (;;) {
      if (this.#transport.hostState?.() === "gone") {
        return true;
      }
      if (Date.now() >= deadline) {
        return this.#transport.hostState?.() === "gone";
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /**
   * The request this driver is currently waiting on, for supervision's
   * pending-request list (#285). `null` when nothing is in flight. The
   * record is evidence only: it never authorizes a resend.
   */
  pendingRequest(): PendingRequest | null {
    const inFlight = this.#inFlight;
    if (inFlight === null) {
      return null;
    }
    return {
      id: inFlight.id,
      method: inFlight.method,
      since: inFlight.since,
      state: "in-flight",
      transport: this.#transport.kind,
      effectScope: operationContract(inFlight.method).effectScope,
    };
  }

  /**
   * Every request whose outcome is not yet proven, from the execution
   * store (#507): in-flight plus timed-out/unknown records the previous
   * generation or a late reconcile left behind. This is the observation
   * store's pending-request projection — evidence only, never a resend
   * authorization.
   */
  pendingRequests(): PendingRequest[] {
    return this.#execution.unresolvedRequests().map((request) => ({
      id: request.id,
      method: request.method,
      since: request.since,
      state: request.state,
      ...(request.transport === null ? {} : { transport: request.transport }),
      effectScope: request.effectScope,
    }));
  }

  /**
   * The UNKNOWN records that hold dispatching `contract`, or null when the
   * operation may proceed (#510). Only `unknown`-state records hold —
   * `timed-out` within this epoch may still deliver a late result, and
   * `in-flight` is live. Read-only operations are never held: the spec's
   * reconcile reads must stay possible while a hold stands.
   *
   * Scope coverage follows spec §UNKNOWNの影響範囲と継続条件, conservatively
   * where the record cannot prove independence: a `session` UNKNOWN holds
   * every mutation, a `target` UNKNOWN holds every mutation too (the
   * contract records no target identity, so no mutation is provably
   * independent of it), and a `shared-resource` UNKNOWN holds only
   * operations in that same scope.
   */
  #unknownHold(
    contract: OperationContract,
  ): { readonly scopes: readonly string[]; readonly requestIds: readonly string[] } | null {
    if (contract.effectClass === "read-only") {
      return null;
    }
    return this.unknownHoldForScope(contract.effectScope);
  }

  /**
   * The UNKNOWN records holding a mutation of `scope`, or null when the
   * operation may proceed (#510, #511). Public so non-bridge lanes —
   * the GUI telemetry surface — can ask the same question the dispatch
   * gate asks; the coverage rule is identical and lives in exactly one
   * place. Never holds reads: callers pass a mutation scope only.
   */
  unknownHoldForScope(
    scope: EffectScope,
  ): { readonly scopes: readonly string[]; readonly requestIds: readonly string[] } | null {
    const held = this.#execution
      .unresolvedRequests()
      .filter((request) => request.state === "unknown");
    if (held.length === 0) {
      return null;
    }
    const scopes = new Set<string>();
    const requestIds: string[] = [];
    for (const request of held) {
      const covers =
        request.effectScope === "session" ||
        request.effectScope === "target" ||
        request.effectScope === scope;
      if (covers) {
        scopes.add(request.effectScope);
        requestIds.push(request.id);
      }
    }
    return requestIds.length === 0 ? null : { scopes: [...scopes], requestIds };
  }

  /**
   * Same-generation timed-out gate (#693): a `timed-out` record in the
   * live epoch means its script may still be executing inside the host —
   * unlike an `unknown` record (a previous generation's unproven outcome),
   * this window is *now*: the engine runs one script at a time, so any
   * dispatch — read, mutation or quit — could produce the second-script
   * contention. The gate waits, bounded by this call's own deadline, for
   * each timed-out request's result file: a landed envelope is local
   * evidence (no host contact), adopted as the record's outcome, and the
   * original request is never resent. While a timed-out outcome stays
   * unproven past the deadline the call is refused unsent with
   * `TimedOutRequestHoldError` — the audit's "wait within remaining
   * budget or refuse with explicit not-sent". Reads are gated here even
   * though the UNKNOWN-hold exempts them: the hazard is a script possibly
   * running *right now*, not an unproven historical outcome.
   */
  async #awaitTimedOutSettled(
    bounded: boolean,
    began: number,
    timeoutMs: number,
    method: string,
  ): Promise<void> {
    // The same cutoff #settle uses, so the wait can never spend the
    // settlement headroom the caller's budget reserved.
    const deadline = bounded ? waitCutoff(began, timeoutMs) : began + timeoutMs;
    for (;;) {
      const pending = this.#execution
        .unresolvedRequests()
        .filter((request) => request.state === "timed-out");
      if (pending.length === 0) {
        return;
      }
      const unresolved: string[] = [];
      for (const request of pending) {
        const probe = probeResult(this.#paths, request.id);
        if (probe.state !== "read") {
          unresolved.push(request.id);
          continue;
        }
        let parsed: ReturnType<typeof parseRequestResult>;
        try {
          parsed = parseRequestResult(probe.envelope, request.id);
        } catch {
          // An invalid or mismatched result envelope proves
          // nothing; the record stays timed-out and the gate keeps holding.
          unresolved.push(request.id);
          continue;
        }
        // The late result proves the script finished; adopt its outcome —
        // ok or host error — into the execution record. The value stays
        // in the outbox for the original caller's requestId join; the
        // request itself is never resent.
        this.#execution.recordRequestSettled(request.id, {
          state: "settled",
          outcome: parsed.ok ? "ok" : "error",
        });
        this.#record("session.late-result", "ok", 0, {
          args: { requestId: request.id, method: request.method },
          result: { adopted: "outcome" },
        });
      }
      if (unresolved.length === 0) {
        return;
      }
      if (performance.now() >= deadline) {
        throw new TimedOutRequestHoldError(unresolved, method);
      }
      await new Promise((resolve) => setTimeout(resolve, REQUEST_POLL_INTERVAL_MS));
    }
  }

  /**
   * Dispose one UNKNOWN request under consumer authorization (#510):
   * `reconciled` when an authoritative readback or the recorded result
   * proved what happened, `discarded` when the affected work copy was
   * abandoned or regenerated from a known state. Returns whether the
   * record transitioned — only `unknown` records may be acknowledged, so
   * this can never rewrite proven history. The disposition is recorded
   * durably and traced; the request's true outcome stays unproven.
   */
  acknowledgeUnknown(
    requestId: string,
    resolution: ExecutionRequestResolution,
  ): boolean {
    if (this.#closed) {
      throw new Error("driver is closed");
    }
    if (resolution !== "reconciled" && resolution !== "discarded") {
      throw new TypeError("resolution must be \"reconciled\" or \"discarded\"");
    }
    const acknowledged = this.#execution.acknowledgeUnknown(requestId, resolution);
    this.#record("session.unknown-acknowledge", acknowledged ? "ok" : "error", 0, {
      args: { requestId, resolution },
      ...(acknowledged
        ? {}
        : {
            error: {
              name: "UnknownRequest",
              message: `no UNKNOWN request ${requestId} to acknowledge`,
            },
          }),
    });
    return acknowledged;
  }

  /**
   * Every trace row this driver writes carries the session epoch (#507,
   * FR-07): the generation id minted at construction, so rows correlate
   * with the execution store's `epoch` and the observation store's
   * `epoch` field across rebuilds and relaunches.
   */
  #record(
    op: string,
    status: TraceStatus,
    durationMs: number,
    detail: Parameters<TraceRecorder["record"]>[3] = {},
  ): void {
    this.#trace.record(op, status, durationMs, {
      epoch: this.#sessionId,
      ...detail,
    });
  }

  /**
   * Decompose a finished (or failed) launch wait into the five readiness
   * stages (#508). `failedPhase` is the `readinessPhase` the wait died
   * in, or null on success. Stage status is derived only from what the
   * wait actually proved — a stage the path does not have is
   * `not-required`, a stage the evidence cannot prove is `unproven`,
   * and `map=loaded` never appears here at all: it is an input to
   * `bootstrap-injection`, not a stage verdict.
   */
  #readinessStages(
    steps: readonly TraceStepTiming[],
    failedPhase: string | null,
    spawnPending = false,
  ): { readonly path: OperationPath | null; readonly stages: readonly ReadinessStageRecord[] } {
    const ms = (stepId: string): number =>
      steps
        .filter((step) => step.stepId === stepId)
        .reduce((total, step) => total + step.durationMs, 0);
    const kind = this.#transport.kind;
    const path = transportPathProfile(kind)?.path ?? null;
    const scriptableOffered = this.#transport.awaitScriptable !== undefined;
    const dispatcher = kind === DISPATCHER_TRANSPORT_KIND;
    const spawnFailed = failedPhase === "process-spawn";
    const scriptableFailed = failedPhase === "scriptable-wait";
    const handshakeFailed =
      failedPhase === "extendscript-response" || failedPhase === "handshake";

    const stage = (
      name: ReadinessStageRecord["stage"],
      status: ReadinessStageStatus,
      durationMs: number,
      detail?: string,
    ): ReadinessStageRecord => ({
      stage: name,
      status,
      durationMs,
      ...(detail === undefined ? {} : { detail }),
    });

    // script-invocation: awaitScriptable is the plugin-image injection
    // gate (#485/#495). in-ae-dispatcher: the same hook waits for a fresh
    // heartbeat — a workload prerequisite, not an injection condition —
    // because delivery is a file drop plus scheduleTask. Neither path
    // treats the probe's answer as readiness; only the handler response
    // (extendscript-response / handshake) completes transport-handshake.
    const injection: ReadinessStageStatus = !scriptableOffered || dispatcher
      ? "not-required"
      : failedPhase === null
        ? "reached"
        : scriptableFailed
          ? "failed"
          : "unproven";
    const workload: ReadinessStageStatus = !dispatcher
      ? "not-required"
      : failedPhase === null || handshakeFailed
        ? "reached"
        : scriptableFailed
          ? "failed"
          : "unproven";

    return {
      path,
      stages: [
        stage(
          "process-identity",
          // A pending launch record proves a process exists but not that
          // it is usable: identity is `unproven`, never `failed` — the
          // spawn itself did happen.
          spawnFailed ? (spawnPending ? "unproven" : "failed") : "reached",
          ms("process-spawn"),
          `transport ${kind} launch resolved`,
        ),
        stage(
          "gui-observation",
          "not-required",
          0,
          "no window appearance is a launch gate; supervision observes independently",
        ),
        stage(
          "bootstrap-injection",
          injection,
          ms("scriptable-wait"),
          dispatcher
            ? "delivery is file drop + scheduleTask; no plugin-image condition"
            : "first-injection conditions for the ExtendScript handler",
        ),
        stage(
          "transport-handshake",
          failedPhase === null
            ? "reached"
            : handshakeFailed
              ? "failed"
              : "unproven",
          ms("extendscript-response") + ms("handshake"),
          "handler answered within the readiness deadline",
        ),
        stage(
          "workload-prerequisite",
          workload,
          ms("scriptable-wait"),
          dispatcher
            ? "fresh dispatcher heartbeat before first dispatch"
            : "no transport-specific precondition",
        ),
      ],
    };
  }

  /** Invoke a host method and return its result, unwrapped. */
  async call<T>(method: string, params: Record<string, unknown> = {}, options: CallOptions = {}): Promise<T> {
    return (await this.#call(method, params, options)) as T;
  }

  async #call(method: string, params: Record<string, unknown>, options: CallOptions): Promise<unknown> {
    if (this.#closed) {
      throw new Error("driver is closed");
    }
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
    const op = options.opName ?? method;
    const began = options.operationStart ?? performance.now();
    const id = nextRequestId();

    const request: RequestEnvelope = {
      v: 1,
      id,
      method,
      params,
      timeoutMs,
      // On a transport that cannot aim a delivery at one instance, every
      // call after the probe must prove it lands in the instance that
      // answered it: `require` makes the host refuse before running anything
      // when the marker is absent (T096). Before this, only `app.quit`
      // carried the check, so an ordinary call could reach — and mutate —
      // an After Effects this session never proved. A transport that can aim
      // its deliveries sends no session field at all.
      ...(options.marker !== undefined
        ? {
            session: {
              id: this.#sessionId,
              ...(options.marker === "adopt" ? { adopt: true } : { require: true }),
            },
          }
        : this.#transport.verifiesDestination === true && this.#started
          ? { session: { id: this.#sessionId, require: true } }
          : {}),
    };

    // Same-generation timed-out gate (#693): a `timed-out` record in the
    // live epoch means its script may still be executing inside the host —
    // the engine runs one script at a time, so dispatching anything now
    // (read, mutation or quit) risks the second-script contention. The
    // gate waits — inside THIS call's own deadline — for the outbox to
    // prove the late outcome, then refuses unsent while it stays unproven.
    // It never censuses the host: a blocking `hostState()` would break the
    // bounded-call guarantee, and a gone host fails the dispatch below on
    // its own honest terms.
    await this.#awaitTimedOutSettled(
      options.operationStart !== undefined,
      began,
      timeoutMs,
      method,
    );

    // UNKNOWN-hold gate (#510, spec §UNKNOWNの影響範囲と継続条件): a
    // mutation whose effect scope an earlier request's UNKNOWN outcome
    // still covers is refused before dispatch — nothing is sent, and the
    // refusal names the requests to reconcile. `app.quit` is exempt:
    // ending the session never depends on proving the unproven state,
    // and the host's own unsaved-changes guard still applies inside AE.
    if (method !== "app.quit") {
      const hold = this.#unknownHold(operationContract(method));
      if (hold !== null) {
        throw new UnknownScopeHoldError(hold.scopes, hold.requestIds, method);
      }
    }

    // #settle decides the outcome — including the timeout recovery — and
    // this is the one place its trace row is written, so no path can record
    // twice or forget to record.
    let settled: SettledCall;
    try {
      settled = await this.#settle(
        id,
        method,
        params,
        request,
        timeoutMs,
        began,
        options.operationStart !== undefined,
        options.abortOnHostGone === true,
        options.beforeInvoke,
      );
    } catch (error) {
      // A settle that throws (e.g. ScriptNotSentError) still leaves an
      // execution record: the request was dispatched and its outcome is
      // the thrown error, never silently absent.
      this.#execution.recordRequestSettled(id, {
        state: "settled",
        outcome: "error",
      });
      throw error;
    }
    this.#execution.recordRequestSettled(id, {
      state: settled.status === "timeout" ? "timed-out" : "settled",
      outcome:
        settled.status === "ok"
          ? settled.detail["result"] !== null &&
            typeof settled.detail["result"] === "object" &&
            (settled.detail["result"] as Record<string, unknown>)["recovered"] === true
            ? "recovered"
            : "ok"
          : settled.status === "timeout"
            ? "timeout"
            : "error",
    }, options.operationStart !== undefined);
    this.#record(op, settled.status, Math.round(performance.now() - began), {
      ...settled.detail,
      // First-class correlation (#507, FR-07): the request id and the
      // UNKNOWN continuation verdict sit next to `args`, not buried in
      // them, so ledger consumers never parse args to join stores.
      requestId: id,
      ...(settled.status === "timeout"
        ? {
            unknownContinuation: unknownContinuationFor(
              operationContract(method).effectScope,
            ),
          }
        : {}),
    });
    if (settled.status !== "timeout" || options.operationStart === undefined) {
      await this.#trace.writes?.drainUntil(Math.min(began + timeoutMs, performance.now() + 25));
    }
    if (settled.status === "ok") {
      return settled.value;
    }
    throw settled.error;
  }

  /**
   * Runs one request to its settled outcome: invoke, wait for the result,
   * and — on a timeout — the recovery wait for the *original* request.
   * Returns what `#call` records and returns or throws; it never records
   * itself, so the trace row is written exactly once by the caller.
   */
  async #settle(
    id: string,
    method: string,
    params: Record<string, unknown>,
    request: RequestEnvelope,
    timeoutMs: number,
    began: number,
    bounded: boolean,
    abortOnHostGone = false,
    beforeInvoke?: () => void,
  ): Promise<SettledCall> {
    const deadline = bounded ? waitCutoff(began, timeoutMs) : began + timeoutMs;
    let phase: "invoke" | "response" = "invoke";
    assertDispatchBudget({ deadline });
    // When #awaitResult produced an error outcome, its detail is kept for
    // the trace record: it carries the method, request id and timeout the
    // generic failure path cannot rebuild.
    let outcomeDetail:
      | { args: Record<string, unknown>; error: { name: string; message: string } }
      | undefined;

    const inFlightSince = new Date().toISOString();
    this.#inFlight = { id, method, since: inFlightSince };
    const contract = operationContract(method);
    this.#execution.recordRequestSent({
      id,
      method,
      transport: this.#transport.kind,
      effectClass: contract.effectClass,
      effectScope: contract.effectScope,
      since: inFlightSince,
    });
    try {
      writeRequest(this.#paths, request);
      const entry = entryScriptPath(this.#paths.root, id);
      writeBootstrapScript({
        entryPath: entry,
        hostScriptPath: this.#stagedHostScriptPath,
        requestPath: `${this.#paths.inbox}/${id}.request.json`,
        resultPath: `${this.#paths.outbox}/${id}.result.json`,
        id,
      });

      // The deadline covers the invocation as well as the wait for a result:
      // on macOS invoke returns only when the script has finished, so a
      // deadline started afterwards never fired for a slow or hung script
      // (observed: a 2 s call answered after 9.9 s on a real AE). Aborting
      // makes the transport stop waiting; the script itself runs on in AE.
      assertDispatchBudget({ deadline });
      beforeInvoke?.();
      const abort = new AbortController();
      // One timer drives both the abort signal and the race's deadline leg:
      // a transport that honours the signal rejects `invoke`; one that
      // ignores it must still not hold the caller past the budget (#296).
      let fireDeadline: () => void = () => {};
      const deadlineReached = new Promise<"deadline">((resolve) => {
        fireDeadline = () => resolve("deadline");
      });
      const disarm = armInvocation(deadline, () => {
        abort.abort();
        fireDeadline();
      });
      // Supervision during the invoke wait (#296): transports differ in
      // when invoke returns — the script lane only returns once AE finished
      // the script, the dispatcher returns at enqueue. A proven blocking
      // phase means the wait is already lost either way, so abort early and
      // let the result wait below run recovery and late-result
      // reconciliation inside the same deadline. Aborting stops *our* wait
      // only; whatever AE is doing continues, and the result file — never a
      // resend — remains the answer.
      let invokeError: unknown = null;
      let invokeRejected = false;
      const invokeSettled = this.#transport
        .invoke(entry, { signal: abort.signal, deadline })
        .then(
          () => undefined,
          (error: unknown) => {
            invokeRejected = true;
            invokeError = error;
          },
        );
      const watch = this.#invokeBlockWatch(abort);
      // Host-gone watch (#648): armed only by callers whose answer can
      // only come from the tracked process. "gone" is a proven absence —
      // the census either finds the pid it pinned or reports gone; an
      // unreadable census stays "unknown" and never fires this.
      const goneWatch =
        abortOnHostGone && typeof this.#transport.hostState === "function"
          ? this.#hostGoneWatch(abort)
          : null;
      let hostGone = false;
      try {
        const winner = await Promise.race([
          invokeSettled.then(() => "invoke" as const),
          watch.fired,
          goneWatch?.fired ?? new Promise<"gone">(() => {}),
          deadlineReached,
        ]);
        if (winner === "blocked") {
          // A transport that honours the abort rejects shortly; one that
          // ignores it must not hold the caller. `invokeSettled` already
          // absorbs the late rejection, and the result wait below takes
          // over with whatever time the deadline still owes.
          if (invokeError instanceof ScriptNotSentError) {
            throw invokeError;
          }
        } else if (winner === "gone") {
          // The tracked host is provably gone: no result can arrive, and
          // waiting out the budget would only delay the honest answer.
          // "Never sent" stays the more specific contract; anything else
          // the invoke surfaced alongside our own abort — including the
          // abandonment rejection the abort itself causes — is secondary
          // to the proven absence.
          hostGone = true;
          if (invokeError instanceof ScriptNotSentError) {
            throw invokeError;
          }
          throw new HostUnavailableError(
            `the After Effects process is gone — ${method} cannot be delivered`,
          );
        } else if (winner === "deadline") {
          // The budget is spent whether or not the transport noticed the
          // abort. A real invoke failure that landed first still wins.
          if (invokeRejected) {
            throw invokeError;
          }
          throw new TimeoutError(method, timeoutMs);
        } else if (invokeRejected) {
          throw invokeError;
        }
        // winner === "invoke" and no rejection: the transport returned and
        // the result wait runs exactly as before.
      } catch (error) {
        // A call that never reached the host is not a timeout of the
        // operation: nothing ran, so there is nothing to recover from and
        // nothing to wait for. It is reported as what it is.
        if (error instanceof ScriptNotSentError) {
          throw error;
        }
        // A gone-host abort is not a timeout: the budget was never spent,
        // the process this call needed stopped existing. Report what it
        // is, not the deadline it never reached.
        if (hostGone) {
          throw error;
        }
        if (abort.signal.aborted) {
          throw new TimeoutError(method, timeoutMs);
        }
        throw error;
      } finally {
        disarm();
        watch.cancel();
        goneWatch?.cancel();
      }

      phase = "response";
      const outcome = await this.#awaitResult(
        id,
        method,
        params,
        deadline,
        timeoutMs,
        !bounded,
      );
      if (outcome.status === "ok") {
        return { status: "ok", value: outcome.value, detail: outcome.detail };
      }
      outcomeDetail = outcome.detail;
      throw outcome.error;
    } catch (error) {
      let failure = error;
      let anomaly: AnomalyKind | undefined;
      if (error instanceof TimeoutError) {
        const protocolCause = error.cause instanceof ProtocolError ? error.cause : undefined;
        let sawWindow = false;
        if (!bounded && protocolCause === undefined && this.#recovery !== undefined) {
          let waited: RecoveryWait;
          try {
            waited = await this.#recoverAndWait(id, method, params, timeoutMs);
          } catch (recoveryError) {
            // A quarantined host is an answer about the session, recorded on
            // session.recover; the operation still leaves its one record.
            // The request was dispatched and timed out, and the recovery
            // that would have reconciled it could not run — its outcome is
            // unknowable, so it settles as `timeout` (unresolved, late
            // result still possible), never as a proven `error` (#529).
            return {
              status: "timeout",
              error: recoveryError,
              detail: {
                ...(outcomeDetail ?? { args: { ...params } }),
                error: errorRecord(recoveryError),
              },
            };
          }
          if (waited.kind === "resolved") {
            return {
              status: "ok",
              value: waited.value,
              detail: { result: { recovered: true, ...summariseResult(waited.value) } },
            };
          }
          if (waited.kind === "answered") {
            return { status: "error", error: waited.error, detail: waited.detail };
          }
          sawWindow = waited.sawWindow;
          anomaly = waited.anomaly;
        }
        // A timeout is not a diagnosis. Before reporting it, ask what the
        // host looked like: a dead process, a live-but-blocked one, a modal
        // window the recovery saw, or honestly unknown. When the block is a
        // classified window the class travels with the error (#523).
        // A synchronous census can itself block for 30s (#324). An expired
        // public call cannot start diagnostics or spend a second grace period.
        const hostCondition = bounded || protocolCause !== undefined
          ? "unknown"
          : this.#timeoutHostCondition(sawWindow);
        const blockingDialogClass =
          hostCondition === "modal" ? this.#blockingDialogClass() : undefined;
        failure = new TimeoutError(
          error.method,
          error.timeoutMs,
          hostCondition,
          Math.round(performance.now() - began),
          blockingDialogClass,
          phase,
          id,
          protocolCause,
        );
      }
      const status: TraceStatus = failure instanceof TimeoutError ? "timeout" : "error";
      return {
        status,
        error: failure,
        detail: {
          ...(outcomeDetail ?? { args: { ...params } }),
          error: errorRecord(failure),
          result: {
            // The operation's side-effect class is fixed before the outcome
            // is read (#342): read-only / verified-retry / unknown-side-effect
            // is the contract a consumer branches on for resend decisions.
            retryClass: classifyOperationRetry(method),
            // The UNKNOWN-hold scope the operation contract declares
            // (#507): consumers reconcile against this, never against a
            // guessed blast radius.
            effectScope: operationContract(method).effectScope,
            ...(failure instanceof TimeoutError && failure.hostCondition !== undefined
              ? {
                  hostCondition: failure.hostCondition,
                  phase: failure.phase,
                  elapsedMs: failure.elapsedMs,
                  timeoutMs: failure.timeoutMs,
                  delivery: failure.delivery,
                  closure: failure.closure,
                  // The taxonomy class behind a modal block (#523), when
                  // supervision classified the window.
                  ...(failure.blockingDialogClass === undefined
                    ? {}
                    : { blockingDialogClass: failure.blockingDialogClass }),
                  // The anomaly the unresolved recovery classified (#342):
                  // expected-modal / human-required / unknown-modal etc.,
                  // so the report names the same kind the recovery saw.
                  ...(anomaly === undefined ? {} : { anomaly }),
                }
              : {}),
          },
        },
      };
    } finally {
      this.#inFlight = null;
    }
  }

  /**
   * One-line supervision summary for trace rows: `phase/health` when a
   * report was observed, `unavailable:<source>` when it was not, and null
   * when no supervision hook exists at all.
   */
  #supervisionReportSummary(): string | null {
    const report = this.#supervision?.report() ?? null;
    if (report === null) {
      return null;
    }
    return report.status === "observed"
      ? `${report.doc.phase}/${report.health}`
      : `unavailable:${report.source}`;
  }

  /**
   * Classifies a timed-out call from what is actually known: a blocking
   * window the recovery observed beats a process probe, and a probe that
   * cannot attribute a process stays "unknown" rather than guessing.
   */
  #timeoutHostCondition(sawWindow: boolean): HostCondition {
    if (sawWindow) {
      return "modal";
    }
    // Supervision may have seen the block the recovery never reached: a
    // blocking phase or a blocking window in the durable report is the same
    // evidence `sawWindow` carries, read from the shared state (#285).
    const report = this.#supervision?.report() ?? null;
    if (report?.status === "observed") {
      const doc = report.doc;
      if (
        SUPERVISION_WAIT_PHASES.has(doc.phase) ||
        (doc.blocking?.windows.some((window) => window.blocking) ?? false)
      ) {
        return "modal";
      }
    }
    const state = this.#transport.hostState?.();
    if (state === "gone") {
      return "gone";
    }
    if (state === "alive") {
      return "unresponsive";
    }
    return "unknown";
  }

  /**
   * The taxonomy class of the blocking window supervision currently
   * reports, when one is classified (#523). Read at timeout time so the
   * error can name the measured class — e.g. the multi-script contention
   * dialog — instead of leaving "a modal window" generic. Returns
   * undefined when no supervision report exists or no blocking window
   * carries a class; it never guesses.
   */
  #blockingDialogClass(): string | undefined {
    const report = this.#supervision?.report() ?? null;
    if (report?.status !== "observed") {
      return undefined;
    }
    for (const window of report.doc.blocking?.windows ?? []) {
      if (window.blocking && window.dialogClass !== null) {
        return window.dialogClass;
      }
    }
    return undefined;
  }

  /**
   * One recovery attempt, traced once. Shared by the post-timeout path and
   * the supervision early trigger (#285) so both record `session.recover`
   * identically. "quarantined" carries the error the caller must surface;
   * it is never retried and never re-sent.
   */
  async #tryRecovery(
    id: string,
    method: string,
    timeoutMs: number,
  ): Promise<
    | { readonly kind: "recovered"; readonly sawWindow: boolean }
    | {
        readonly kind: "unresolved";
        readonly sawWindow: boolean;
        readonly anomaly?: AnomalyKind;
      }
    | { readonly kind: "quarantined"; readonly error: HostQuarantinedError }
  > {
    const recovery = this.#recovery;
    if (recovery === undefined) {
      return { kind: "unresolved", sawWindow: false };
    }
    let outcome: Awaited<ReturnType<HostRecovery["attempt"]>>;
    try {
      outcome = await recovery.attempt({ requestId: id, method, timeoutMs });
    } catch (error) {
      this.#record("session.recover", "error", 0, {
        error: { name: nameOf(error), message: errorMessage(error) },
      });
      return { kind: "unresolved", sawWindow: false };
    }
    const sawWindow = outcome.window !== undefined;
    // Quit-loss evidence (#686): the timed-out request was `app.quit`, the
    // recovery quarantined, and the owned target verifies gone (pid + start
    // time — `hostState()` answers "gone" only on that proof; a census that
    // cannot be read answers "unknown" and nothing is claimed). The quit's
    // delivery stays unknown: the error still fails closed, it just stops
    // looking like an unexplained quarantine.
    const quitLoss: QuitLoss | undefined =
      method === "app.quit" &&
      outcome.code !== undefined &&
      this.#transport.hostState?.() === "gone"
        ? { requestId: id, delivery: "unknown", target: "gone" }
        : undefined;
    // Supervision context on the recovery row (#287): which durable phase
    // and observation health the attempt ran under, so the trace links the
    // GUI mutation/audit record to the state that motivated it.
    const supervision = this.#supervisionReportSummary();
    // Recovery evidence manifest (#342): the attempt's facts — operation,
    // outcome, window, expected-modal name, before/after images, uncapturable
    // gaps — bound into one artifact document next to the screenshots. A
    // write failure is traced, never thrown: evidence must not break the
    // recovery it describes.
    const evidence = writeRecoveryEvidence(
      this.#paths.artifacts,
      recoveryEvidenceRecord({
        requestId: id,
        method,
        timeoutMs,
        outcome,
        supervision,
      }),
    );
    if (evidence.path === null) {
      this.#record("session.recover-evidence", "error", 0, {
        error: { name: "EvidenceWriteError", message: evidence.error ?? "unknown" },
      });
    }
    this.#record("session.recover", outcome.recovered ? "ok" : "error", 0, {
      result: {
        recovered: outcome.recovered,
        evidence: outcome.evidence,
        ...(supervision === null ? {} : { supervision }),
        ...(outcome.outcome === undefined ? {} : { outcome: outcome.outcome }),
        ...(outcome.code === undefined ? {} : { code: outcome.code }),
        ...(quitLoss === undefined ? {} : { quitLoss }),
        ...(outcome.window === undefined ? {} : { window: outcome.window }),
        ...(outcome.expectedModal === undefined ? {} : { expectedModal: outcome.expectedModal }),
        ...(outcome.screenshotPath === undefined ? {} : { screenshot: outcome.screenshotPath }),
        ...(outcome.screenshotAfterPath === undefined
          ? {}
          : { screenshotAfter: outcome.screenshotAfterPath }),
        ...(outcome.screenshotNote === undefined ? {} : { screenshotNote: outcome.screenshotNote }),
        ...(evidence.path === null ? {} : { evidence: evidence.path }),
      },
    });
    if (!outcome.recovered) {
      // Terminal recovery outcomes are supervision state too (#544):
      // an unmeasured window quarantines the session and a measured
      // human-only window parks it at needs-human, so durable readers
      // (`ae.supervisionState()`, detached supervisors, other consumers)
      // see the same answer the caller just got — not a stale `blocked`.
      // The machine owns validity: a refused transition is ignored,
      // never forced.
      if (this.#supervision?.dispatch !== undefined) {
        if (outcome.code !== undefined) {
          this.#supervision.dispatch({ kind: "quarantine", reason: outcome.evidence });
        } else if (outcome.dialogTier === "human-required") {
          this.#supervision.dispatch({ kind: "needs-human", reason: outcome.evidence });
        } else if (outcome.expectedModal === undefined) {
          // The recovery was refused before it could classify the window —
          // the console-session guard, an unserviceable AX tree, a lease it
          // never reached. The monitor's own observation still classified
          // what is up, so the durable blocking tiers decide the terminal
          // phase here: an unmeasured blocking window quarantines and a
          // human-required one parks at needs-human, instead of leaving the
          // session in `blocked` until the deadline with nobody told why.
          // Expected-modal refusals are excluded: that window has a
          // registered owner and "blocked" is its honest state.
          const report = this.#supervision.report();
          if (report?.status === "observed") {
            const tiers = (report.doc.blocking?.windows ?? [])
              .filter((window) => window.blocking)
              .map((window) => window.tier);
            if (tiers.includes("unknown")) {
              this.#supervision.dispatch({
                kind: "quarantine",
                reason:
                  `recovery refused (${outcome.evidence}) and supervision classifies a ` +
                  "blocking window as unmeasured; nothing may be pressed",
              });
            } else if (tiers.includes("human-required")) {
              this.#supervision.dispatch({
                kind: "needs-human",
                reason:
                  `recovery refused (${outcome.evidence}) and supervision classifies a ` +
                  "blocking window as human-required",
              });
            }
          }
        }
      }
      if (outcome.code !== undefined) {
        return {
          kind: "quarantined",
          error: new HostQuarantinedError(
            outcome.evidence,
            quitLoss === undefined ? undefined : { quitLoss },
          ),
        };
      }
      return {
        kind: "unresolved",
        sawWindow,
        ...(sawWindow
          ? {
              anomaly: classifyAnomaly({
                expectedModal: outcome.expectedModal,
                dialogTier: outcome.dialogTier,
              }),
            }
          : {}),
      };
    }
    return { kind: "recovered", sawWindow };
  }

  /**
   * Tries to unblock the host, then waits for the *original* request.
   *
   * The request that timed out may still be running inside After Effects: a
   * timeout says the answer did not arrive in time, not that the work was
   * abandoned. Sending it again would run it twice — a render, a project
   * open, an export. So after a recovery the driver waits for the result of
   * the request it already sent, and only reports a failure when that result
   * does not arrive either.
   *
   * Returns the recovered result. "Unresolved" means no result arrived
   * either (the caller then reports the original timeout), with `sawWindow`
   * recording whether the recovery observed a blocking window — what lets
   * the timeout be classified "modal". It throws the host's error when the
   * original request finished with one — the recovery unblocked it, so its
   * answer is the real outcome.
   */
  async #recoverAndWait(
    id: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<RecoveryWait> {
    const recovery = this.#recovery;
    if (recovery === undefined) {
      return { kind: "unresolved", sawWindow: false };
    }
    const attempt = await this.#tryRecovery(id, method, timeoutMs);
    if (attempt.kind === "quarantined") {
      // A quarantined state is an answer, not a timeout: the blocking window
      // is a human's decision and the operation must not be retried. Throwing
      // here keeps the caller from reading a licence dialog as "try again".
      throw attempt.error;
    }
    if (attempt.kind === "unresolved") {
      return {
        kind: "unresolved",
        sawWindow: attempt.sawWindow,
        ...(attempt.anomaly === undefined ? {} : { anomaly: attempt.anomaly }),
      };
    }
    const result = await this.#awaitResult(id, method, params, performance.now() + this.#recoveryGraceMs, timeoutMs, false);
    if (result.status === "ok") {
      return { kind: "resolved", value: result.value };
    }
    // An error the host itself sent is the answer to the request that timed
    // out: the recovery unblocked it and the operation it had already started
    // failed. Reporting the earlier timeout would hide the host's error and
    // invite the caller to send the operation again. A result that never
    // became readable is not an answer — the caller keeps the timeout.
    if (result.error instanceof HostError) {
      return { kind: "answered", error: result.error, detail: result.detail };
    }
    return { kind: "unresolved", sawWindow: attempt.sawWindow };
  }

  /**
   * Watches the supervision report while `invoke` is awaited (#296).
   * `fired` resolves `"blocked"` — after aborting the invoke wait — when the
   * durable state proves a blocking phase, and stays pending otherwise:
   * `cancel()` or a missing hook simply lets the invoke wait run to its own
   * deadline. An absent or `unavailable` report never fires, so a dead
   * monitor cannot fake a block or a clean screen.
   */
  #invokeBlockWatch(abort: AbortController): {
    readonly fired: Promise<"blocked">;
    readonly cancel: () => void;
  } {
    const supervision = this.#supervision;
    if (supervision === undefined) return { fired: new Promise(() => {}), cancel: () => {} };
    return watchInvoke(abort, "blocked", () => {
      const report = supervision.report();
      return report?.status === "observed" && SUPERVISION_WAIT_PHASES.has(report.doc.phase);
    }, (notify) => supervision.subscribe?.((doc) => {
      if (SUPERVISION_WAIT_PHASES.has(doc.phase)) notify();
    }));
  }

  /**
   * Host-gone watch (#648): polls the transport's proven host state and
   * aborts the call's wait when the tracked process is provably gone.
   * Same cadence as supervision polling — a process census is a `ps` /
   * `tasklist` spawn, cheap enough at 1s but not worth tightening. Only
   * `"gone"` fires; `"unknown"` (unreadable census, unattested attach)
   * keeps waiting exactly as before, because an unproven state is not a
   * death certificate.
   */
  #hostGoneWatch(abort: AbortController): {
    readonly fired: Promise<"gone">;
    readonly cancel: () => void;
  } {
    return watchInvoke(abort, "gone", () => this.#transport.hostState?.() === "gone");
  }

  async #awaitResult(
    id: string,
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    timeoutMs: number,
    allowEarlyRecovery = true,
  ): Promise<
    | {
        status: "ok";
        value: unknown;
        detail: { args: Record<string, unknown>; result: Record<string, unknown> };
      }
    | {
        status: "error";
        error: Error;
        detail: { args: Record<string, unknown>; error: { name: string; message: string } };
      }
  > {
    let interval = REQUEST_POLL_INTERVAL_MS;
    // Kept so a deadline reached with an unparseable file reports the real
    // cause instead of a bare timeout.
    let lastUnreadable: string | undefined;
    let lastUnreadableBytes: number | undefined;
    let rejectedEnvelope = false;
    // Supervision early trigger (#285): at most one attempt per wait, at
    // most one report read per second. The original request is never
    // resent — a recovered block simply lets its already-running script
    // finish inside the same deadline.
    let lastSupervisionCheck = 0;
    let supervisionRecoveryTried = false;

    for (;;) {
      // The deadline is checked before the result probe, not after: the
      // event loop can stall past the budget (synchronous supervision
      // observation, #571), and a result that lands after the deadline
      // must not be silently adopted as a plain `ok` — the timeout has
      // to surface so recovery/grace can reconcile it explicitly.
      if (performance.now() >= deadline) {
        // An undecodable file has a publication diagnostic. A decoded but
        // rejected envelope cannot attest to completion of this request.
        const cause =
          lastUnreadable === undefined
            ? null
            : new ProtocolError(
                `result file for ${method} (${id}) was never parseable: ${lastUnreadable}` +
                  (lastUnreadableBytes === 0 ? EMPTY_RESULT_HINT : ""),
              );
        return {
          status: "error",
          error: rejectedEnvelope && cause !== null
            ? new TimeoutError(method, timeoutMs, undefined, undefined, undefined, "response", id, cause)
            : cause ?? new TimeoutError(method, timeoutMs),
          detail: {
            args: { method, ...params, timeoutMs, requestId: id },
            error:
              cause === null
                ? { name: "TimeoutError", message: `${method} timed out after ${timeoutMs}ms` }
                : { name: "ProtocolError", message: cause.message },
          },
        };
      }
      const probe = probeResult(this.#paths, id);
      if (performance.now() >= deadline) continue;

      if (probe.state === "unreadable") {
        // The result exists but is not yet a whole envelope. The host publishes
        // by rename, and falls back to a direct write when the rename fails;
        // only that fallback can be observed half-written. Keep polling.
        if (!rejectedEnvelope) {
          lastUnreadable = probe.reason;
          lastUnreadableBytes = probe.bytes;
        }
      } else if (probe.state === "read") {
        let parsed;
        try {
          parsed = parseRequestResult(probe.envelope, id);
        } catch (error) {
          lastUnreadable = (error as Error).message;
          lastUnreadableBytes = undefined;
          rejectedEnvelope = true;
        }
        if (parsed !== undefined) {
          if (parsed.ok) {
            const value = parsed.result;
            return {
              status: "ok",
              value,
              detail: { args: { method, ...params, requestId: id }, result: summariseResult(value) },
            };
          }
          return {
            status: "error",
            error: new HostError(parsed.error),
            detail: {
              args: { method, ...params, requestId: id },
              error: { name: parsed.error.name, message: parsed.error.message },
            },
          };
        }
      }
      if (
        allowEarlyRecovery &&
        !rejectedEnvelope &&
        !supervisionRecoveryTried &&
        this.#recovery !== undefined &&
        this.#supervision !== undefined &&
        Date.now() - lastSupervisionCheck >= SUPERVISION_POLL_MS
      ) {
        lastSupervisionCheck = Date.now();
        const report = this.#supervision.report();
        if (
          report?.status === "observed" &&
          SUPERVISION_WAIT_PHASES.has(report.doc.phase)
        ) {
          supervisionRecoveryTried = true;
          const attempt = await this.#tryRecovery(id, method, timeoutMs);
          if (attempt.kind === "quarantined") {
            return {
              status: "error",
              error: attempt.error,
              detail: {
                args: { method, ...params, requestId: id },
                error: errorRecord(attempt.error),
              },
            };
          }
          // "recovered" and "unresolved" both keep polling: the request may
          // still finish inside the same deadline, and the timeout path
          // remains the fallback if it does not.
        }
      }
      await sleep(Math.min(interval, Math.max(0, deadline - performance.now())));
      interval = Math.min(interval * 1.5, REQUEST_POLL_MAX_INTERVAL_MS);
    }
  }
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The `{name, message}` error shape every trace row carries, extended with
 * the structured quit-loss evidence when the failure is a quarantine that
 * verified the quit's target gone (#686). Other errors record exactly what
 * they always did.
 */
function errorRecord(error: unknown): {
  name: string;
  message: string;
  quitLoss?: QuitLoss;
} {
  return {
    name: nameOf(error),
    message: errorMessage(error),
    ...(error instanceof HostQuarantinedError && error.quitLoss !== undefined
      ? { quitLoss: error.quitLoss }
      : {}),
  };
}

function summariseResult(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object") {
    return { value };
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(entry)) {
      out[key] = `[array(${entry.length})]`;
    } else if (entry !== null && typeof entry === "object") {
      out[key] = "{...}";
    } else {
      out[key] = entry;
    }
  }
  return out;
}

export { parseRequestEnvelope, ProtocolError };
