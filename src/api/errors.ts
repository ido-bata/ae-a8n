/**
 * Errors the public API throws.
 *
 * Every failure a caller can meaningfully branch on has its own type. A
 * `HostError` bubbling out of the bridge with a raw ExtendScript message is a
 * leak, not an API.
 */

import { HostError, ProtocolError } from "../protocol/envelope.js";
import { StorageShortfallError } from "../platform/storage-diagnostic.js";
import {
  HostLeftRunningError,
  HostQuarantinedError,
  HostUnavailableError,
  TimeoutError,
  TimedOutRequestHoldError,
  UnknownScopeHoldError,
} from "../driver/core.js";
import { errorMessage } from "../errors.js";
import type { HostCondition, QuitLoss } from "../driver/core.js";
import {
  AttachTargetError,
  ScriptNotSentError,
  type AttachFailureReason,
} from "../driver/transport.js";
import { ScriptInvocationError } from "../driver/script-invocation.js";
import { classifyAppleEventError } from "../driver/apple-denials.js";
import {
  humanAction,
  inspectAction,
  nextAction,
  retryAction,
  waitAction,
  type NextAction,
} from "../supervision/plan/next-actions.js";
import type { PropertyKind } from "./types.js";

export {
  AttachTargetError,
  HostLeftRunningError,
  HostQuarantinedError,
  HostUnavailableError,
  ProtocolError,
  ScriptNotSentError,
  StorageShortfallError,
  TimeoutError,
  TimedOutRequestHoldError,
  UnknownScopeHoldError,
};

export class AfterEffectsError extends Error {
  /** Operation that failed, as it appears in the trace. */
  readonly op: string;
  /** The diagnostic code, when the failure has one the caller may act on. */
  readonly code?: string;
  /**
   * What the host looked like when a call timed out — `gone`,
   * `unresponsive`, `modal` or `unknown`. Present only on timeout failures;
   * the `TimeoutError` that produced it stays available as `cause`.
   */
  readonly hostCondition?: HostCondition;
  /**
   * The taxonomy class of the blocking window behind a `modal` timeout
   * (#523) — e.g. `after-effects-second-script`. Present only when
   * supervision classified the window; callers branch on the named class,
   * never on the bare condition.
   */
  readonly blockingDialogClass?: string;
  /**
   * Machine-readable next actions for this failure (#341): the same
   * `kind`/`allowed`/`code`/`reason.code` contract the CLI envelope and
   * the supervision report use. Present on errors `contextualise`
   * produces; absent on errors thrown directly by validation code.
   */
  readonly nextActions?: readonly NextAction[];
  /**
   * Structured quit-loss evidence (#686), present only when a quarantined
   * `app.quit` verified its owned target gone: the request id whose ack was
   * lost, `delivery: "unknown"`, `target: "gone"`. Never a success signal —
   * the close still failed; this separates "quit probably landed" from an
   * unexplained quarantine.
   */
  readonly quitLoss?: QuitLoss;
  readonly recovery?: Readonly<{
    delivery: "not-sent" | "unknown";
    state: "not-required" | "unrecovered";
    reentry: "blocked";
  }>;

  constructor(
    message: string,
    op: string,
    options?: {
      cause?: unknown;
      code?: string;
      hostCondition?: HostCondition;
      blockingDialogClass?: string;
      nextActions?: readonly NextAction[];
      quitLoss?: QuitLoss;
      recovery?: AfterEffectsError["recovery"];
    },
  ) {
    super(message, options);
    this.name = "AfterEffectsError";
    this.op = op;
    if (options?.code !== undefined) {
      this.code = options.code;
    }
    if (options?.hostCondition !== undefined) {
      this.hostCondition = options.hostCondition;
    }
    if (options?.blockingDialogClass !== undefined) {
      this.blockingDialogClass = options.blockingDialogClass;
    }
    if (options?.nextActions !== undefined) {
      this.nextActions = options.nextActions;
    }
    if (options?.quitLoss !== undefined) {
      this.quitLoss = options.quitLoss;
    }
    if (options?.recovery !== undefined) {
      this.recovery = Object.freeze({ ...options.recovery });
    }
  }
}

export class EntityNotFoundError extends AfterEffectsError {
  /** Entity kind, e.g. `composition` or `effect`. */
  readonly kind: string;

  constructor(kind: string, id: string, op: string) {
    super(`${kind} not found: ${id}`, op, {
      nextActions: [
        nextAction({
          kind: "automatic",
          allowed: true,
          code: "entity.not-found",
          reason: "permitted",
          action:
            "List the session's entities and re-issue with an identifier that exists; nothing was changed.",
        }),
      ],
    });
    this.name = "EntityNotFoundError";
    this.kind = kind;
  }
}

/**
 * The open project has unsaved changes and the operation would discard them.
 * Not a failure of After Effects: a decision the caller has to make, by
 * repeating the call with `unsavedChanges: "discard"`.
 */
export class UnsavedChangesError extends AfterEffectsError {
  constructor(op: string, options?: { cause?: unknown }) {
    super(`${op} refused: the open project has unsaved changes`, op, {
      ...options,
      nextActions: [
        nextAction({
          kind: "automatic",
          allowed: true,
          code: "project.unsaved-changes",
          reason: "permitted",
          action:
            "Decide explicitly: repeat the call with `unsavedChanges: \"discard\"` to drop the changes, or save/close the project first. Automation must not choose silently.",
        }),
      ],
    });
    this.name = "UnsavedChangesError";
  }
}

/**
 * The operation changes After Effects in a way only the session that started
 * it may: running a menu command, or setting the process environment. A host
 * that was already running, or whose identity cannot be confirmed, belongs to
 * someone else. `ownership` is what the session saw.
 */
export class HostNotOwnedError extends AfterEffectsError {
  readonly ownership: string;

  constructor(op: string, ownership: string, evidence: string) {
    super(`${op} refused: this session does not own After Effects (${ownership}: ${evidence})`, op, {
      nextActions: [
        humanAction(
          "session.ownership",
          "session-policy",
          "This session may not perform the operation on a host it does not own. " +
            "Launch a session that owns the target, or pass the matching `authorization` grant at launch for an attached host.",
        ),
      ],
    });
    this.name = "HostNotOwnedError";
    this.ownership = ownership;
  }
}

/**
 * The loaded host script does not declare the method. Nothing was sent: an
 * unknown name is refused before a request is written, so a typo cannot
 * become an After Effects error far from its cause.
 */
export class ExtensionMethodNotFoundError extends AfterEffectsError {
  readonly method: string;
  readonly declared: readonly string[];

  constructor(op: string, method: string, declared: readonly string[]) {
    super(
      `${op} refused: the host script declares no method "${method}"` +
        (declared.length === 0 ? " (it declares none)" : `; declared: ${declared.join(", ")}`),
      op,
      {
        nextActions: [
          nextAction({
            kind: "automatic",
            allowed: true,
            code: "extension.method-not-found",
            reason: "permitted",
            action: `Call one of the declared methods (${declared.join(", ") || "none"}) or rebuild the extension; nothing was sent.`,
          }),
        ],
      },
    );
    this.name = "ExtensionMethodNotFoundError";
    this.method = method;
    this.declared = declared;
  }
}

/**
 * A read or write of a property that has no value a script can use: a
 * NO_VALUE or CUSTOM_VALUE property, or a group. Nothing was written.
 */
export class PropertyHasNoValueError extends AfterEffectsError {
  /** Why there is no value: `no-value`, `custom-value`, or `group`. */
  readonly kind: Exclude<PropertyKind, "value">;
  /** The parameter identifier the caller used. */
  readonly property: string;

  constructor(
    kind: Exclude<PropertyKind, "value">,
    property: string,
    op: string,
    options?: { cause?: unknown },
  ) {
    super(`${op} refused: ${property} has no value to read or write (${kind})`, op, {
      ...options,
      nextActions: [
        nextAction({
          kind: "automatic",
          allowed: true,
          code: "parameter.no-value",
          reason: "permitted",
          action:
            "Pick a property that holds a scriptable value (check `kind` via the property list); nothing was written.",
        }),
      ],
    });
    this.name = "PropertyHasNoValueError";
    this.kind = kind;
    this.property = property;
  }
}

/**
 * A value of the wrong shape for the property's type: a number for a point
 * or colour, an array for a single number, the wrong number of elements, or
 * a non-finite element. The host refuses before writing; nothing changed.
 */
export class ParameterValueError extends AfterEffectsError {
  /** The property's value type, e.g. `COLOR`. */
  readonly valueType: string;
  /** The parameter identifier the caller used. */
  readonly property: string;

  constructor(valueType: string, property: string, op: string, message: string, options?: { cause?: unknown }) {
    super(`${op} refused: ${message}`, op, {
      ...options,
      nextActions: [
        nextAction({
          kind: "automatic",
          allowed: true,
          code: "parameter.bad-value",
          reason: "permitted",
          action:
            "Fix the value's shape for the property's value type and retry; the host refused before writing, so nothing changed.",
        }),
      ],
    });
    this.name = "ParameterValueError";
    this.valueType = valueType;
    this.property = property;
  }
}

export { HostError };
export type { AttachFailureReason };

/** Next actions for a timed-out call, keyed on the classified host state (#341). */
function timeoutNextActions(
  hostCondition: HostCondition | undefined,
  blockingDialogClass?: string,
): readonly NextAction[] {
  switch (hostCondition) {
    case "modal":
      // Multi-script contention (#523): AE reported that a second script was
      // not run while another was still running. Whether the timed-out
      // request was the rejected script or is still queued behind the first
      // is unproven — the outcome stays unknown and the request is never
      // resent blindly. The recovery tail is the same authorized path every
      // modal timeout names; only the diagnosis differs.
      if (blockingDialogClass === "after-effects-second-script") {
        return [
          waitAction(
            "runtime.timeout.contention",
            "AE reported a second script was rejected while another script was still running. Wait for the blocking phase to clear, then re-check `ae.supervisionState()` — the script engine may still be finishing prior work.",
          ),
          inspectAction(
            "runtime.timeout.contention",
            "The blocking window is the measured `after-effects-second-script` class (#523): AE explicitly did not run a second script. Whether the timed-out request was that script is unproven — reconcile against the session trace before any resend.",
          ),
          nextAction({
            kind: "automatic",
            allowed: false,
            code: "session.rebuild",
            reason: "requires-permission",
            action:
              "On an owned session the designed recovery is authorized relaunch, not a dialog click: `AfterEffects.terminate({ sessionRoot, permit: \"terminate-owned-host\" })` when the host still lives, then `AfterEffects.rebuild({ sessionRoot })`. Withheld from automation: it signals a live process, so it needs the explicit permit grant first.",
          }),
          humanAction(
            "runtime.timeout.contention",
            "requires-human",
            "A human resolves the dialog only when the blocking class is a consent or data decision, the session cannot prove ownership, or the authorized relaunch already ran and the same class persists. Do not resend the timed-out request — its outcome is unproven.",
          ),
        ];
      }
      // A blocking window may still be recovered by supervision; the
      // durable report is the authority on whether automation may act.
      // PoC-D (#498): an After Effects modal effectively kills the
      // process, and PoC-C-1 (#496) measured that synthetic Return does
      // not reach it — so key-level dismiss is NOT the recovery. The
      // recovery is the authorized relaunch path on an owned session;
      // a human is needed only for consent/data classes or unproven
      // ownership (goal G2 — detection alone is not recovery).
      return [
        waitAction(
          "runtime.timeout.modal",
          "A modal window may be blocking After Effects. Wait within the supervision phase deadline, then re-check `ae.supervisionState()`; automation never presses unmeasured dialogs.",
        ),
        inspectAction(
          "runtime.timeout.modal",
          "Read the supervision report for the blocking window's tier and classification before deciding anything else.",
        ),
        nextAction({
          kind: "automatic",
          allowed: false,
          code: "session.rebuild",
          reason: "requires-permission",
          action:
            "On an owned session the designed recovery is authorized relaunch, not a dialog click: `AfterEffects.terminate({ sessionRoot, permit: \"terminate-owned-host\" })` when the host still lives, then `AfterEffects.rebuild({ sessionRoot })` — termination scrubs the AppStates record so crash-repair modals do not re-arm. Withheld from automation: it signals a live process, so it needs the explicit permit grant first.",
        }),
        humanAction(
          "runtime.timeout.modal",
          "requires-human",
          "A human resolves the dialog only when the blocking class is a consent or data decision (licence, sign-in, unsaved changes), the session cannot prove ownership, or the authorized relaunch already ran and the same class persists. Do not resend the timed-out request — its outcome is unproven.",
        ),
      ];
    case "gone":
      return [
        inspectAction(
          "runtime.timeout.gone",
          "Read `ae.supervisionState()`: only a `blocked`/`process-gone` document on an owned session proves the host is gone.",
        ),
        nextAction({
          kind: "automatic",
          allowed: false,
          code: "session.rebuild",
          reason: "session-policy",
          action:
            "`AfterEffects.rebuild` may relaunch only after supervision proves process loss on an owned session; attached and unknown sessions are never restarted.",
        }),
        humanAction(
          "runtime.timeout.gone",
          "requires-human",
          "If the session cannot prove ownership, a human decides whether to relaunch After Effects.",
        ),
      ];
    case "unresponsive":
      return [
        waitAction(
          "runtime.timeout.unresponsive",
          "The After Effects process is alive but did not answer (busy, render, or startup). Wait and retry the read-only check; do not resend the timed-out request — its outcome is unproven.",
        ),
        inspectAction(
          "runtime.timeout.unresponsive",
          "Check `ae.supervisionState()` and the session trace for what the host was doing at the deadline.",
        ),
      ];
    case "unknown":
      return [
        inspectAction(
          "runtime.timeout.unknown",
          "The host condition could not be classified. Read `ae.supervisionState()` and the session trace before assuming the host is gone or alive.",
        ),
        humanAction(
          "runtime.timeout.unknown",
          "unsafe-to-automate",
          "Do not resend or rebuild on an unclassified timeout; a human confirms the host state first.",
        ),
      ];
    default:
      return [
        inspectAction(
          "runtime.timeout",
          "The call timed out without a host classification. Read `ae.supervisionState()` and the session trace; the timed-out request's outcome is unproven and must not be resent.",
        ),
      ];
  }
}

/** Next actions for an Apple Events denial, keyed on the stable error number. */
function appleEventNextActions(code: number): readonly NextAction[] {
  if (code === -1708 || code === -1743) {
    return [
      humanAction(
        `apple-events.${code}`,
        "requires-permission",
        "macOS refused the Apple Event: grant After Effects automation/trust permission in System Settings (or approve the prompt in After Effects), then retry. ae-a8n never changes OS permission settings itself.",
      ),
      inspectAction(
        `apple-events.${code}`,
        "The session trace records the denied call; nothing ran.",
      ),
    ];
  }
  if (code === -1712) {
    return [
      waitAction(
        `apple-events.${code}`,
        "After Effects showed a modal dialog. Wait within the supervision deadline and re-check `ae.supervisionState()`; the request's outcome is unproven.",
      ),
      inspectAction(`apple-events.${code}`, "Read the supervision report for the blocking window's tier."),
    ];
  }
  if (code === -609) {
    return timeoutNextActions("gone");
  }
  return [
    inspectAction(
      `apple-events.${code}`,
      "Read the session trace and `ae.supervisionState()`; the denial number is recorded there.",
    ),
  ];
}

/**
 * Re-labels a transport error with the operation that produced it, keeping the
 * original as `cause` so nothing is lost. Every produced `AfterEffectsError`
 * also carries machine-readable `nextActions` (#341) so a caller that never
 * read the supervision Skill can still decide the next permitted step.
 */
export function contextualise(op: string, error: unknown): never {
  if (error instanceof EntityNotFoundError) {
    throw error;
  }
  if (error instanceof HostError && error.name === "UnsavedChangesError") {
    throw new UnsavedChangesError(op, { cause: error });
  }
  if (error instanceof HostError) {
    throw new AfterEffectsError(
      `${op} failed in After Effects: ${error.message}` +
        (error.aeError === undefined ? "" : ` (AE error ${error.aeError})`),
      op,
      {
        cause: error,
        nextActions: [
          inspectAction(
            "bridge.host-error",
            "The host reported a script error; the request's outcome is known (it failed). Read the session trace for the AE error, fix the script or inputs, then retry deliberately.",
          ),
        ],
      },
    );
  }
  if (error instanceof HostUnavailableError) {
    // A failed readiness wait carries its own classification (#444): a
    // `modal-blocked` launch gets the same authorized-recovery contract a
    // runtime modal timeout does — relaunch on an owned session, human
    // only for consent/data classes or unproven ownership (goal G2).
    const readiness = error.readiness;
    const nextActions: NextAction[] = [
      inspectAction(
        "runtime.readiness",
        "The readiness wait failed with a structured classification; `ae.supervisionState()` and the session trace carry the blocking evidence.",
      ),
    ];
    if (readiness?.reason === "modal-blocked") {
      nextActions.push(
        nextAction({
          kind: "automatic",
          allowed: false,
          code: "session.rebuild",
          reason: "requires-permission",
          action:
            `The launch saw ${readiness.code}: on an owned session the designed recovery is authorized relaunch — ` +
            '`AfterEffects.terminate({ sessionRoot, permit: "terminate-owned-host" })` when the host still lives, ' +
            "then `AfterEffects.rebuild({ sessionRoot })` (or a fresh `launch`) — termination scrubs the AppStates " +
            "record so crash-repair modals do not re-arm. Withheld from automation: it signals a live process, so it " +
            "needs the explicit permit grant first.",
        }),
        humanAction(
          "runtime.readiness.modal",
          "requires-human",
          "A human resolves the dialog only when the blocking class is a consent or data decision (licence, sign-in, unsaved changes), the session cannot prove ownership, or the authorized relaunch already ran and the same class persists.",
        ),
      );
    } else if (readiness?.reason === "probe-failure" || readiness?.reason === "timeout") {
      nextActions.push(
        nextAction({
          kind: "automatic",
          allowed: false,
          code: "session.rebuild",
          reason: "session-policy",
          action:
            "`AfterEffects.rebuild` may relaunch only after supervision proves process loss on an owned session; attached and unknown sessions are never restarted.",
        }),
      );
    }
    throw new AfterEffectsError(`${op} failed: ${error.message}`, op, {
      cause: error,
      nextActions,
    });
  }
  if (error instanceof TimeoutError) {
    throw new AfterEffectsError(error.message, op, {
      cause: error,
      ...(error.hostCondition !== undefined ? { hostCondition: error.hostCondition } : {}),
      ...(error.blockingDialogClass !== undefined
        ? { blockingDialogClass: error.blockingDialogClass }
        : {}),
      nextActions: timeoutNextActions(error.hostCondition, error.blockingDialogClass),
    });
  }
  if (error instanceof ScriptInvocationError) {
    // A refused or unanswered Apple Event carries a number with a distinct
    // remedy (-1708 trust, -1743 Automation, -1712 modal, -609 gone). Name
    // it and its next action instead of leaving a raw osascript line.
    const denial = classifyAppleEventError(error.stderr);
    throw new AfterEffectsError(
      denial === null
        ? `${op} failed: ${error.message}`
        : `${op} failed: ${error.message} ` +
            `(Apple Events ${denial.code}: ${denial.meaning}. Next: ${denial.nextAction})`,
      op,
      {
        cause: error,
        nextActions:
          denial === null
            ? [
                inspectAction(
                  "bridge.script-invocation",
                  "The script invocation failed before a classified denial; read the session trace for stderr.",
                ),
              ]
            : appleEventNextActions(denial.code),
      },
    );
  }
  if (error instanceof ScriptNotSentError) {
    // The call never reached the host: it did not fail there, and nothing ran.
    throw new AfterEffectsError(
      `${op} was not sent to After Effects: ${error.message}. Nothing ran.`,
      op,
      {
        cause: error,
        nextActions: [
          retryAction(
            "runtime.not-sent",
            "The request provably never reached After Effects, so retrying the same call is safe — nothing ran.",
          ),
          inspectAction(
            "runtime.not-sent",
            "If retries keep failing, read the session trace for why the request could not be delivered.",
          ),
        ],
      },
    );
  }
  if (error instanceof HostLeftRunningError) {
    // The process this session started is still out there and is not this
    // session's to quit. The code and the identity travel so a caller (and
    // the run report) can tell this from a timeout it may be tempted to retry.
    throw new AfterEffectsError(error.message, op, {
      cause: error,
      code: error.code,
      nextActions: [
        inspectAction(
          error.code,
          "The launched host is still running; its pid and identity are recorded in launch provenance (phase \"spawned\"), so terminate can re-prove it live.",
        ),
        nextAction({
          kind: "automatic",
          allowed: true,
          code: "runtime.host-left-running",
          reason: "permitted",
          action:
            "Terminate the spawned host via `AfterEffects.terminate({ sessionRoot, permit: \"terminate-owned-host\" })` — graceful first, force only as the escalation the permit consents to — then launch or rebuild again. Never resend the probe that failed.",
        }),
        humanAction(
          "runtime.host-left-running",
          "requires-human",
          "Only when terminate cannot prove the recorded host (census unreadable or ambiguous) does a human decide whether to keep or quit the leftover After Effects process.",
        ),
      ],
    });
  }
  if (error instanceof HostQuarantinedError) {
    // A licence, sign-in or permission window: the operation is blocked on a
    // person, not late. The code travels so a caller (and the run report) can
    // tell this apart from a timeout it may be tempted to retry.
    throw new AfterEffectsError(error.message, op, {
      cause: error,
      code: error.code,
      ...(error.quitLoss === undefined ? {} : { quitLoss: error.quitLoss }),
      nextActions: [
        inspectAction(
          error.code,
          "A licence, sign-in or permission window is blocking After Effects; `ae.supervisionState()` carries the window's classification.",
        ),
        humanAction(
          "runtime.host-quarantined",
          "requires-permission",
          "A human resolves the licence/sign-in/permission prompt inside After Effects; automation never approves consent, licence or OS permission dialogs.",
        ),
      ],
    });
  }
  if (error instanceof UnknownScopeHoldError) {
    // The UNKNOWN-hold gate (#510): nothing was sent. The release is the
    // caller's authorized disposition — reconcile against an authoritative
    // readback or acknowledge the affected work copy as discarded — or a
    // terminate → rebuild into a new epoch. Reads continue meanwhile.
    throw new AfterEffectsError(error.message, op, {
      cause: error,
      code: error.code,
      nextActions: [
        inspectAction(
          error.code,
          "Nothing was sent. `ae.pendingRequests()` lists the UNKNOWN request(s) holding this operation; their recorded results and the session trace are the reconcile evidence.",
        ),
        nextAction({
          kind: "automatic",
          allowed: true,
          code: "runtime.unknown-hold",
          reason: "permitted",
          action:
            "After reconciling against an authoritative readback, call `ae.acknowledgeUnknown(requestId, \"reconciled\")`; if the affected work copy is abandoned or regenerated from a known state, `ae.acknowledgeUnknown(requestId, \"discarded\")`. The request's true outcome stays unproven either way.",
        }),
        humanAction(
          "runtime.unknown-hold",
          "requires-human",
          "If the UNKNOWN cannot be reconciled or safely discarded, terminate the owned host (`permit: \"terminate-owned-host\"`) and rebuild the session; a human decides only when neither path is provable.",
        ),
      ],
    });
  }
  if (error instanceof TimedOutRequestHoldError) {
    // The same-generation timed-out gate (#693): nothing was sent. The
    // timed-out request's script may still be executing inside After
    // Effects, and the engine runs one script at a time — dispatching
    // now could produce the second-script contention. The gate lifts
    // itself: every later call re-checks the outbox without contacting
    // the host, so the first call after the late result lands proceeds.
    throw new AfterEffectsError(error.message, op, {
      cause: error,
      code: error.code,
      nextActions: [
        inspectAction(
          error.code,
          "Nothing was sent. `ae.pendingRequests()` lists the timed-out request(s); their result files are re-checked on every call without contacting the host.",
        ),
        retryAction(
          "runtime.timed-out-hold",
          "Retry the operation once the timed-out request's late result lands — the next call reconciles it locally and proceeds. The timed-out request is never resent; its original outcome stays `timed-out`/`unknown` evidence, not a resend.",
        ),
        humanAction(
          "runtime.timed-out-hold",
          "requires-human",
          "If no late result ever lands and the window must close now, a human decides whether to terminate the owned host (`permit: \"terminate-owned-host\"`) and rebuild the session — termination is the only path that proves the running script is gone.",
        ),
      ],
    });
  }
  if (error instanceof ProtocolError) {
    throw new AfterEffectsError(
      `${op} got an unreadable response from the After Effects bridge: ${error.message}`,
      op,
      {
        cause: error,
        nextActions: [
          inspectAction(
            "bridge.protocol",
            "The bridge answered with an unreadable response; the request's outcome is unproven — do not resend. Read the session trace for the raw exchange.",
          ),
        ],
      },
    );
  }
  if (error instanceof StorageShortfallError) {
    // The session storage write provably did not complete (#696): nothing
    // was sent, so the failure is "not sent", not "unknown". Retrying
    // unchanged fails identically — the remedy is space on the named
    // volume or a different sessionRoot, and nothing is deleted to make
    // room.
    throw new AfterEffectsError(error.message, op, {
      cause: error,
      code: error.code,
      nextActions: [
        inspectAction(
          error.code,
          "The session storage write did not complete and nothing was sent to After Effects. `error.path`, `error.shortfall.freeBytes` and `error.shortfall.writeBytes` carry the measured diagnosis; the session trace records the failing write.",
        ),
        humanAction(
          "runtime.storage-shortfall",
          "requires-human",
          "Free space on the volume holding the session root, or relaunch with `sessionRoot` on a volume that has room, then retry the operation — the failed write provably did not send anything. Retrying without more space fails the same way; ae-a8n never deletes caches or changes settings to make room.",
        ),
      ],
    });
  }
  if (error instanceof AfterEffectsError) {
    throw error;
  }
  throw new AfterEffectsError(
    `${op} failed: ${errorMessage(error)}`,
    op,
    {
      cause: error,
      nextActions: [
        inspectAction(
          "runtime.error",
          "An unclassified failure stopped the operation; read the session trace for the underlying error before retrying.",
        ),
      ],
    },
  );
}
