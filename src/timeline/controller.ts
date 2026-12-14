/**
 * Timeline operation orchestration (#364, `specs/workspace-editing.md`
 * §3 W2). Platform-neutral: pane resolution and row enumeration arrive
 * through the injected `DockedPaneObserver` (#361), mouse delivery through
 * `TimelineMouseOps`, and every oracle through `TimelineReadback` — so the
 * contract is identical on macOS, Windows (when it lands) and in tests.
 *
 * Safety shape, mirroring `PanelController`/`MenuController`:
 *
 *   - Every op re-resolves the pane locator against a fresh AX walk +
 *     census; nothing caches a pane, row or coordinate across calls.
 *   - Every act is `mutate-gui`: the injected gate is fail-closed (absent
 *     means refuse), `attribution !== "owned"` refuses before anything
 *     posts, and the mouse channel is preflighted — a missing `drag`/`click`
 *     vehicle refuses `unsupported` rather than posting half an op.
 *   - Coordinates come only from re-verified frames: the row's own AX
 *     frame, the navigator node's AX frame, or a `TimelineRulerGeometry`
 *     that must still sit inside the resolved pane frame. Drift is
 *     `stale-locator`; there is no remembered-position fallback (spec §6).
 *   - The oracle is the hybrid pattern: GUI act + DOM readback. The act
 *     channel and the read channel are recorded on every result; nothing
 *     is claimed from one channel alone.
 *   - Postcondition waits are bounded (spec §10): poll `comp.time` /
 *     selection readback until the deadline, then report `indeterminate`
 *     with the last observed value. Resend is prohibited — a second drag
 *     would scrub twice; the only retry is a fresh caller-initiated op.
 *
 * Verification level of everything here: `automated test` against fakes.
 * Whether `comp.time` tracks a real GUI scrub, and whether CGEvent drags
 * land on AE's custom-drawn timeline at all, are the spec's prime
 * real-host questions (§11) — unverified until the real-host lane runs.
 */

import { randomUUID } from "node:crypto";

import { PanelError } from "../panels/types.js";
import type {
  DockedPaneObserver,
} from "../panels/docked/observer.js";
import type {
  DockedPaneLocator,
  DockedPaneResolution,
} from "../panels/docked/resolve.js";
import {
  resolveAxPath,
} from "../panels/docked/ax-node.js";
import type { PanelFrame } from "../panels/types.js";
import type { CompInfo, CompTime } from "../api/types.js";
import {
  TimelineError,
  type CalibrateRulerRequest,
  type CalibrateRulerResult,
  type NavigateKeyframeRequest,
  type NavigateKeyframeResult,
  type RulerCalibrationAct,
  type RulerCalibrationEvidence,
  type ScrubRequest,
  type ScrubResult,
  type SelectRowRequest,
  type SelectRowResult,
  type TimelineErrorCode,
  type TimelineDeliveryOutcome,
  type TimelineMouseDelivery,
  type TimelineMouseOps,
  type TimelineOpRecord,
  type TimelinePoint,
  type TimelineReadback,
  type TimelineRulerGeometry,
  type TimelineRowLocator,
  type TimelineVerdict,
} from "./types.js";

/** The mutate-gui gate row for one timeline op (fail-closed when absent). */
export type TimelineOperation =
  | "scrub"
  | "calibrate-ruler"
  | "select-row"
  | "navigate-keyframe";

export type TimelineMutationGate = (
  op: TimelineOperation,
) => { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** Bounded postcondition wait (spec §10). */
export type TimelinePostcondition = {
  /** Total wait budget after the act, ms. Default 3000. */
  readonly timeoutMs?: number;
  /** Poll interval, ms. Default 100. */
  readonly intervalMs?: number;
  /** `comp.time` frame tolerance — spec AC is ±1 frame. Default 1. */
  readonly toleranceFrames?: number;
};

export type TimelineControllerOptions = {
  /** The docked-pane observer bound to the target pid (observe-class). */
  readonly pane: DockedPaneObserver;
  /** The pane locator every op re-resolves — a locator, not a handle. */
  readonly paneLocator: DockedPaneLocator;
  /** Mouse delivery; absent channels refuse `unsupported` at preflight. */
  readonly mouse: TimelineMouseOps;
  /** The DOM readback oracle. */
  readonly readback: TimelineReadback;
  /**
   * The mutate-gui gate. Fail-closed: absent means every op refuses.
   * Production wires `timelineMutationGate()`; tests inject allow/deny.
   */
  readonly authorizeMutation?: TimelineMutationGate;
  readonly postcondition?: TimelinePostcondition;
  /**
   * Topmost-window probe at a global point — the foreign-window yield
   * check `calibrateRuler` runs before every probe act. Returns the
   * occupying window's pid (or null when nothing is hit-testable).
   * Absent means calibration refuses `unsupported`: exploratory drags
   * without a yield check could land on a foreign window, so the op
   * fails closed rather than guessing (spec §6, #603).
   */
  readonly topmostAt?: (point: TimelinePoint) => { readonly pid: number } | null;
  /** `calibrateRuler` budget overrides (tests tighten; production defaults). */
  readonly calibration?: {
    readonly settleMs?: number;
    readonly maxActs?: number;
    readonly maxDurationMs?: number;
  };
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => Date;
  readonly newOperationId?: () => string;
};

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_INTERVAL_MS = 100;
const DEFAULT_TOLERANCE_FRAMES = 1;
/** Frame-containment slack when checking the ruler sits inside the pane. */
const FRAME_TOLERANCE = 2;
/**
 * Axis re-verification probe placement (#603 residual): two drags that
 * release at these fractions of the ruler width re-derive the live
 * frame→x map immediately before the scrub drag. 30%/70% maximizes
 * slope discrimination while staying clear of the edges.
 */
const AXIS_PROBE_A_FRAC = 0.3;
const AXIS_PROBE_B_FRAC = 0.7;
/** Minimum probe separation; below it the slope is unmeasurable. */
const AXIS_PROBE_MIN_SPAN_PX = 8;
/**
 * Landing slack, in screen points, folded into the probe agreement
 * tolerance: the drag release x and the rendered indicator x can differ
 * by a few points, which the frame oracle amplifies by frames-per-px.
 */
const AXIS_PROBE_X_SLACK_PX = 4;

/**
 * `calibrateRuler` tuning, ported from the measured PoC
 * (`scripts/poc/timeline/calibrate.mjs`, realhost-2026-12-02 evidence).
 * The ruler strip sits at the top of the docked Timeline pane; the
 * sweep never reaches the layer rows below the band — a horizontal
 * drag there could marquee-select layers, which is outside the
 * calibration contract. The extended band is a fallback for panes
 * whose ruler sits lower than the primary estimate.
 */
const CALIBRATION = {
  /** Settle between a probe act and its single `comp.time` read. */
  settleMs: 400,
  /** Candidate-row step inside the bounded ruler region, points. */
  yStep: 4,
  /** Consecutive unsafe (foreign/unattributed) probes before abort. */
  consecutiveYieldAbort: 8,
  /** Hard cap on total probe acts across all phases (#660 T03). */
  maxActs: 48,
  /** Monotonic wall-clock budget for the whole calibration (#660 T03). */
  maxDurationMs: 60_000,
  /** Sweep-drag x span as pane-width fractions (skips the name column). */
  sweepFromFrac: 0.42,
  sweepToFrac: 0.9,
  /** Slope/click x span as pane-width fractions. */
  axisFromFrac: 0.38,
  axisInset: 8,
  /** Assumed ruler-strip height in points for the emitted geometry. */
  rulerHeight: 10,
  /** Max relative disagreement between directional slope samples. */
  slopeTolerance: 0.25,
  /** Anchor click position along [axisFrom, axisTo] (fraction). */
  confirmFromFrac: 0.5,
  /** Independent confirming click position (fraction). */
  confirmToFrac: 0.8,
  /** ±frames the confirming click's observed frame may deviate. */
  confirmToleranceFrames: 1,
} as const;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Map the panel contract's codes onto this module's vocabulary. */
function asTimelineError(error: unknown): TimelineError {
  if (error instanceof TimelineError) {
    return error;
  }
  if (error instanceof PanelError) {
    const code: TimelineErrorCode =
      error.code === "ambiguous"
        ? "ambiguous-target"
        : error.code;
    return new TimelineError(code, error.message, {
      candidates: error.candidates,
      cause: error,
    });
  }
  return new TimelineError("unavailable", errorText(error), { cause: error });
}

/** `inner` must sit inside `outer`, within FRAME_TOLERANCE points. */
function frameContains(outer: PanelFrame, inner: PanelFrame): boolean {
  return (
    inner.x >= outer.x - FRAME_TOLERANCE &&
    inner.y >= outer.y - FRAME_TOLERANCE &&
    inner.x + inner.width <= outer.x + outer.width + FRAME_TOLERANCE &&
    inner.y + inner.height <= outer.y + outer.height + FRAME_TOLERANCE &&
    inner.width > 0 &&
    inner.height > 0
  );
}

function centerOf(frame: PanelFrame): TimelinePoint {
  return {
    x: frame.x + frame.width / 2,
    y: frame.y + frame.height / 2,
  };
}

/**
 * Normalize a vehicle's delivery answer to the typed contract (#660
 * T02): legacy `boolean | void` maps onto it — `true`/`void` is
 * `posted`, `false` is `not-sent` and is only honest when the vehicle
 * guarantees nothing was delivered (no partial send; see
 * `TimelineMouseOps`). `"partial"`/`"unknown"` are explicit outcomes a
 * partially-delivering vehicle must return instead of `false`.
 */
function normalizeDelivery(
  outcome: boolean | void | TimelineDeliveryOutcome,
): TimelineDeliveryOutcome {
  if (outcome === undefined || outcome === true || outcome === "posted") {
    return "posted";
  }
  if (outcome === false || outcome === "not-sent") {
    return "not-sent";
  }
  return outcome;
}

function clampX(ruler: TimelineRulerGeometry, x: number): number {
  const lo = ruler.frame.x;
  const hi = ruler.frame.x + ruler.frame.width;
  return Math.min(Math.max(x, lo), hi);
}

export class TimelineController {
  readonly #pane: DockedPaneObserver;
  readonly #paneLocator: DockedPaneLocator;
  readonly #mouse: TimelineMouseOps;
  readonly #readback: TimelineReadback;
  readonly #authorizeMutation: TimelineMutationGate | undefined;
  readonly #topmostAt:
    | ((point: TimelinePoint) => { readonly pid: number } | null)
    | undefined;
  readonly #calibration: {
    settleMs: number;
    maxActs: number;
    maxDurationMs: number;
  };
  readonly #postcondition: { timeoutMs: number; intervalMs: number; toleranceFrames: number };
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => Date;
  readonly #newOperationId: () => string;

  constructor(options: TimelineControllerOptions) {
    this.#pane = options.pane;
    this.#paneLocator = options.paneLocator;
    this.#mouse = options.mouse;
    this.#readback = options.readback;
    this.#authorizeMutation = options.authorizeMutation;
    this.#topmostAt = options.topmostAt;
    this.#calibration = {
      settleMs: options.calibration?.settleMs ?? CALIBRATION.settleMs,
      maxActs: options.calibration?.maxActs ?? CALIBRATION.maxActs,
      maxDurationMs:
        options.calibration?.maxDurationMs ?? CALIBRATION.maxDurationMs,
    };
    this.#postcondition = {
      timeoutMs: options.postcondition?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      intervalMs: options.postcondition?.intervalMs ?? DEFAULT_INTERVAL_MS,
      toleranceFrames:
        options.postcondition?.toleranceFrames ?? DEFAULT_TOLERANCE_FRAMES,
    };
    this.#sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? (() => new Date());
    this.#newOperationId = options.newOperationId ?? (() => randomUUID());
  }

  /**
   * One fresh pane resolution; `PanelError` codes map onto
   * `TimelineError` so callers see one vocabulary.
   */
  #resolve(): DockedPaneResolution {
    try {
      return this.#pane.identify(this.#paneLocator);
    } catch (error) {
      throw asTimelineError(error);
    }
  }

  #requireOwned(resolution: DockedPaneResolution, op: TimelineOperation): void {
    const attribution = resolution.target.surface.attribution;
    if (attribution !== "owned") {
      throw new TimelineError(
        "unproven",
        `${op} refused: the resolved pane's pid attribution is "${attribution}", ` +
          'not "owned"; acting on it could drive another After Effects instance',
      );
    }
  }

  #requireMutationAllowed(op: TimelineOperation): void {
    const gate = this.#authorizeMutation?.(op) ?? {
      allowed: false as const,
      reason:
        "no mutation gate is configured for timeline operations; every act is a " +
        "mutate-gui class pending the A-SAFETY review recorded in " +
        "docs/gui-supervision-safety-gates.md",
    };
    if (!gate.allowed) {
      throw new TimelineError(
        "refused",
        `${op} refused by the mutation gate: ${gate.reason}`,
      );
    }
  }

  /** Fail-closed channel preflight: a missing vehicle refuses before gating effects. */
  #requireChannel(
    op: TimelineOperation,
    channel: "click" | "drag",
  ): void {
    const present =
      channel === "click" ? "click" in this.#mouse : "drag" in this.#mouse;
    if (!present) {
      throw new TimelineError(
        "unsupported",
        `${op} requires the "${channel}" mouse vehicle, which this build does ` +
          "not provide (the B-IME mouse helpers are a separate ticket); " +
          "refusing before anything posts",
      );
    }
  }

  #record(
    operation: TimelineOpRecord["operation"],
    resolution: DockedPaneResolution,
    aimedAt: TimelineOpRecord["aimedAt"],
    verdict: TimelineVerdict,
    refusal: TimelineOpRecord["refusal"],
  ): TimelineOpRecord {
    return {
      operationId: this.#newOperationId(),
      operation,
      operationClass: "mutate-gui",
      target: resolution.target,
      channel: "gui-act+dom-readback",
      aimedAt,
      verdict,
      refusal,
      observedAt: this.#now().toISOString(),
    };
  }

  /**
   * Post one mouse event under the typed delivery contract (#660 T02).
   * `not-sent` is a provable non-post → `refused`; `partial`/`unknown`
   * mean the outcome cannot be proven → `indeterminate`. Nothing is
   * ever resent here (spec §10).
   */
  async #post(
    channel: "click" | "drag",
    run: () => TimelineMouseDelivery,
  ): Promise<void> {
    let outcome: boolean | void | TimelineDeliveryOutcome;
    try {
      outcome = await run();
    } catch (error) {
      throw new TimelineError(
        "indeterminate",
        `the ${channel} was attempted but the delivery channel failed: ${errorText(error)}; ` +
          "the outcome is unknown — re-observe before any retry",
        { cause: error },
      );
    }
    const delivery = normalizeDelivery(outcome);
    if (delivery === "not-sent") {
      throw new TimelineError(
        "refused",
        `the platform ${channel} reported it did not land; nothing was posted — ` +
          "re-resolve and retry",
      );
    }
    if (delivery !== "posted") {
      throw new TimelineError(
        "indeterminate",
        `the ${channel} delivery outcome is ${delivery}: the gesture may ` +
          "have partially landed — re-observe before any retry",
      );
    }
  }

  /**
   * The bounded postcondition wait (spec §10). Polls `read` until `accept`
   * passes or the deadline expires. A readback that never answers once is
   * `unavailable` — an oracle that cannot be read cannot verify anything.
   * Deadline expiry is `met:false` — the caller reports `indeterminate`,
   * never a resend.
   */
  async #waitForPostcondition<T>(
    read: () => Promise<T> | T,
    accept: (value: T) => boolean,
  ): Promise<{ met: boolean; last: T | null }> {
    const deadline = this.#now().getTime() + this.#postcondition.timeoutMs;
    let last: T | null = null;
    let answered = false;
    for (;;) {
      try {
        const value = await read();
        answered = true;
        last = value;
        if (accept(value)) {
          return { met: true, last };
        }
      } catch {
        // A transient readback failure is a poll miss, not a verdict —
        // the deadline decides. A readback that NEVER answers is caught
        // below as `unavailable`.
      }
      if (this.#now().getTime() >= deadline) {
        break;
      }
      await this.#sleep(this.#postcondition.intervalMs);
    }
    if (!answered) {
      throw new TimelineError(
        "unavailable",
        "the DOM readback oracle never answered during the postcondition " +
          "wait; the act's outcome cannot be verified",
      );
    }
    return { met: false, last };
  }

  /** Match a visible row by text + optional ordinal; never nearest-match. */
  #matchRow(rows: readonly { readonly ordinal: number; readonly text: string; readonly axPath: string; readonly frame: PanelFrame | null }[], locator: TimelineRowLocator): (typeof rows)[number] {
    const want = locator.text.trim();
    const byText = rows.filter((row) => row.text.trim() === want);
    if (byText.length === 0) {
      throw new TimelineError(
        "not-found",
        `no visible row in the timeline pane has text ${JSON.stringify(locator.text)}`,
      );
    }
    let candidates = byText;
    if (locator.ordinal !== undefined) {
      candidates = byText.filter((row) => row.ordinal === locator.ordinal);
      if (candidates.length === 0) {
        const atOrdinal = rows.find((row) => row.ordinal === locator.ordinal);
        throw new TimelineError(
          "stale-locator",
          `row ordinal ${locator.ordinal} does not name a row with text ` +
            `${JSON.stringify(locator.text)}` +
            (atOrdinal === undefined
              ? " (no such ordinal in the current listing)"
              : ` (it is ${JSON.stringify(atOrdinal.text.trim())})`) +
            "; the pane's row listing drifted — re-resolve",
        );
      }
    }
    if (candidates.length > 1) {
      throw new TimelineError(
        "ambiguous-target",
        `${candidates.length} visible rows have text ${JSON.stringify(locator.text)}; ` +
          "pass row.ordinal to disambiguate — nearest-match is prohibited",
        {
          candidates: candidates.map(
            (row) => `#${row.ordinal} axPath=${row.axPath} "${row.text.trim()}"`,
          ),
        },
      );
    }
    const only = candidates[0];
    if (only === undefined) {
      throw new TimelineError("not-found", "row matching produced no candidate");
    }
    return only;
  }

  #requireRowFrame(
    row: { readonly axPath: string; readonly frame: PanelFrame | null },
    what: string,
  ): PanelFrame {
    if (row.frame === null) {
      throw new TimelineError(
        "unproven",
        `${what} (axPath ${row.axPath}) exposes no AX frame; a row without ` +
          "geometry cannot be clicked honestly — reported, not guessed",
      );
    }
    return row.frame;
  }

  /** Map a comp-frame value to a pane-global x inside the ruler rect. */
  #frameToX(ruler: TimelineRulerGeometry, frameValue: number): number {
    const span = ruler.endFrame - ruler.startFrame;
    if (!Number.isFinite(span) || span === 0) {
      throw new TimelineError(
        "unavailable",
        "the ruler geometry has a zero frame span; frame→x mapping is undefined",
      );
    }
    const t = (frameValue - ruler.startFrame) / span;
    return clampX(ruler, ruler.frame.x + t * ruler.frame.width);
  }

  /** The ruler rect must still sit inside the resolved pane frame. */
  #requireRulerInsidePane(
    paneFrame: PanelFrame,
    ruler: TimelineRulerGeometry,
  ): void {
    if (!frameContains(paneFrame, ruler.frame)) {
      throw new TimelineError(
        "stale-locator",
        "the ruler geometry no longer sits inside the resolved pane frame " +
          `(${JSON.stringify(ruler.frame)} vs pane ${JSON.stringify(paneFrame)}); ` +
          "the timeline layout drifted — re-measure and retry",
      );
    }
  }

  /**
   * T05 freshness proof (#660 residual): the ruler geometry's
   * provenance must bind to the LIVE target on every axis the readback
   * surface can observe — pid, pane axPath, comp name AND the
   * session-scoped item index (same-name comps are different items),
   * parent-window identity, pane surface frame, and the comp.info
   * signature the axis was scaled from. Missing provenance, a missing
   * comp item identity, or any drift refuses `stale-locator` before
   * input; a failed pre-read refuses `unavailable` for the same
   * reason. Zoom/scroll state has no DOM readback — that residual is
   * documented on `TimelineRulerGeometry.provenance`, not hidden.
   */
  async #requireFreshRuler(
    resolution: DockedPaneResolution,
    ruler: TimelineRulerGeometry,
    comp: string,
  ): Promise<void> {
    const provenance = ruler.provenance;
    if (provenance === undefined) {
      throw new TimelineError(
        "stale-locator",
        "the ruler geometry carries no freshness provenance; without " +
          "the pid/pane/comp/window/frame/signature binding its " +
          "freshness cannot be proven — re-run calibrateRuler",
      );
    }
    const surface = resolution.target.surface;
    const windowId = surface.windowIndex ?? surface.windowNumber ?? null;
    const drift: string[] = [];
    if (provenance.pid !== resolution.target.pid) {
      drift.push(`pid ${provenance.pid} vs ${resolution.target.pid}`);
    }
    if (provenance.paneAxPath !== resolution.pane.path) {
      drift.push(`pane ${provenance.paneAxPath} vs ${resolution.pane.path}`);
    }
    if (provenance.comp !== comp) {
      drift.push(
        `comp ${JSON.stringify(provenance.comp)} vs ${JSON.stringify(comp)}`,
      );
    }
    if ((provenance.windowId ?? null) !== windowId) {
      drift.push(`window ${provenance.windowId ?? "none"} vs ${windowId ?? "none"}`);
    }
    if (
      !frameContains(provenance.paneFrame, surface.frame) ||
      !frameContains(surface.frame, provenance.paneFrame)
    ) {
      drift.push(
        `pane frame ${JSON.stringify(provenance.paneFrame)} vs ${JSON.stringify(surface.frame)}`,
      );
    }
    if (drift.length > 0) {
      throw new TimelineError(
        "stale-locator",
        `the ruler geometry's provenance no longer matches the live ` +
          `target (${drift.join("; ")}); the timeline drifted — ` +
          "re-run calibrateRuler",
      );
    }
    // Comp identity + axis signature need fresh DOM reads: a same-name
    // comp swap changes itemIndex, a comp edit changes the signature.
    // Unavailable reads refuse before mutation — an unverifiable
    // freshness claim is not a permission.
    let info: CompInfo;
    try {
      info = await this.#readback.comp(comp);
    } catch (error) {
      throw new TimelineError(
        "unavailable",
        `scrub could not re-read comp.info for ${JSON.stringify(comp)} ` +
          `to verify ruler freshness: ${errorText(error)}`,
        { cause: error },
      );
    }
    if (
      info.duration !== provenance.compSignature.duration ||
      info.frameRate !== provenance.compSignature.frameRate
    ) {
      throw new TimelineError(
        "stale-locator",
        `comp.info changed since calibration (duration ` +
          `${provenance.compSignature.duration}s/${provenance.compSignature.frameRate}fps ` +
          `vs ${info.duration}s/${info.frameRate}fps); the measured axis ` +
          "no longer describes the comp — re-run calibrateRuler",
      );
    }
    let active: {
      readonly name: string;
      readonly comp: boolean;
      readonly itemIndex?: number;
    } | null = null;
    try {
      active = (await this.#readback.activeComp?.()) ?? null;
    } catch {
      active = null;
    }
    if (
      active === null ||
      active.comp !== true ||
      active.name !== comp ||
      active.itemIndex !== provenance.compItemIndex
    ) {
      throw new TimelineError(
        "stale-locator",
        `the active comp no longer matches the calibrated item ` +
          `(expected ${JSON.stringify(comp)}#${provenance.compItemIndex}, ` +
          `live ${active === null ? "none" : `${JSON.stringify(active.name)}#${active.itemIndex ?? "?"}`}); ` +
          "the timeline may be bound to a different comp — re-run calibrateRuler",
      );
    }
  }

  /** Enumerate the pane's rows fresh; `PanelError`s map to `TimelineError`. */
  #rows(locator: DockedPaneLocator) {
    try {
      return this.#pane.rows(locator);
    } catch (error) {
      throw asTimelineError(error);
    }
  }

  /**
   * Measure the timeline ruler's geometry for `comp` on the resolved
   * pane (#603, hardened by #660). The comp.time-guided calibration
   * ported from `scripts/poc/timeline/calibrate.mjs`, reworked to the
   * ticket's safety contract:
   *
   *   - Bounded region (T03): the sweep covers only the strip between
   *     the pane top and the topmost framed row — the ruler zone. A
   *     pane with no framed rows has no provable ruler-only region and
   *     refuses rather than sweeping layer/property rows.
   *   - Positive ownership (T01): every act is preceded by a fresh
   *     pane resolution that must match the calibration's pid +
   *     pane axPath + frame, and by a topmost probe that must return
   *     exactly the owned pid. Null, throw, foreign or unattributed
   *     hits skip the act; they never post input.
   *   - Delivery honesty (T02): a `false` vehicle result is a proven
   *     non-post (safe miss); a thrown delivery or a lost post-read is
   *     an unknown outcome that stops the whole op — no further
   *     probes, no resend. A missing pre-read means the act is skipped
   *     without mutating.
   *   - Bounded budget (T03): hard caps on total acts and elapsed
   *     time, monotonic — the yield budget is never reset between
   *     bands (there is one band).
   *   - Mapping validity (T04): frames-per-px requires two directional
   *     slope samples that agree within tolerance; the time origin is
   *     anchored by one click and confirmed by an independent second
   *     click whose observed frame must match the prediction within
   *     ±1 frame. NaN/inconsistent geometry fails closed.
   *   - Freshness (T05): the emitted geometry carries provenance
   *     (pid + pane axPath + comp + timestamp); scrub re-resolves the
   *     pane after calibration and refuses `stale-locator` on any
   *     drift instead of reusing pre-calibration geometry.
   *
   * The op stays gated as `calibrate-ruler` — refused under the
   * current A-SAFETY disposition; this contract is the evidence input
   * for a future disposition decision, not an authorization.
   */
  async calibrateRuler(request: CalibrateRulerRequest): Promise<CalibrateRulerResult> {
    const op: TimelineOperation = "calibrate-ruler";
    this.#requireMutationAllowed(op);
    this.#requireChannel(op, "drag");
    this.#requireChannel(op, "click");
    if (this.#topmostAt === undefined) {
      throw new TimelineError(
        "unsupported",
        "calibrate-ruler requires a topmost-window probe to prove " +
          "positive ownership before every exploratory act; this " +
          "build provides none, so calibration refuses rather than " +
          "posting unverified input",
      );
    }
    if (this.#readback.activeComp === undefined) {
      throw new TimelineError(
        "unsupported",
        "calibrate-ruler requires an active-comp readback " +
          "(TimelineReadback.activeComp) to prove the GUI still shows " +
          "the target comp; this build provides none",
      );
    }
    const topmostAt = this.#topmostAt;
    const budget = {
      maxActs: this.#calibration.maxActs,
      maxDurationMs: this.#calibration.maxDurationMs,
      deadline: this.#now().getTime() + this.#calibration.maxDurationMs,
    };

    const initial = this.#resolve();
    this.#requireOwned(initial, op);
    const identity = {
      pid: initial.target.pid,
      paneAxPath: initial.pane.path,
      paneFrame: initial.target.surface.frame,
      // Parent-window identity for the T05 freshness binding: the
      // docked pane's windowIndex, falling back to windowNumber.
      windowId:
        initial.target.surface.windowIndex ??
        initial.target.surface.windowNumber ??
        null,
    };

    const finish = (
      verdict: TimelineVerdict,
      ruler: TimelineRulerGeometry | null,
      calibration: RulerCalibrationEvidence | null,
      aimedAt: TimelineOpRecord["aimedAt"],
      refusal: TimelineOpRecord["refusal"],
    ): CalibrateRulerResult => ({
      ...this.#record("timeline.calibrate-ruler", initial, aimedAt, verdict, refusal),
      ruler,
      calibration,
    });

    // --- Fresh target proof (T01/T05) ---------------------------------
    // Before every act: re-resolve the pane and require the same owned
    // pid, pane axPath and frame (drift = stale-locator abort), then a
    // topmost probe that must return exactly the owned pid.
    const acts: RulerCalibrationAct[] = [];
    let actCount = 0;
    let stopped: { code: TimelineErrorCode; reason: string } | null = null;

    const recordAct = (
      kind: RulerCalibrationAct["kind"],
      from: TimelinePoint | null,
      to: TimelinePoint | null,
      outcome: RulerCalibrationAct["outcome"],
      deltaFrames: number | null = null,
    ): void => {
      acts.push({ kind, from, to, outcome, deltaFrames });
    };

    /** Fresh pane identity check; throws stale-locator/unproven on drift. */
    const requireSameTarget = (): void => {
      const resolution = this.#resolve();
      this.#requireOwned(resolution, op);
      const surface = resolution.target;
      const same =
        surface.pid === identity.pid &&
        resolution.pane.path === identity.paneAxPath &&
        frameContains(surface.surface.frame, identity.paneFrame) &&
        frameContains(identity.paneFrame, surface.surface.frame);
      if (!same) {
        throw new TimelineError(
          "stale-locator",
          "the pane identity or frame drifted during calibration " +
            `(pid ${surface.pid} vs ${identity.pid}, pane ` +
            `${resolution.pane.path} vs ${identity.paneAxPath}); ` +
            "aborting rather than posting input against a moved target",
        );
      }
    };

    /** Topmost must positively name the owned pid — anything else yields. */
    const ownedTopmost = (point: TimelinePoint): "owned" | "yield" | "unknown" => {
      try {
        const top = topmostAt(point);
        if (top === null) return "unknown";
        return top.pid === identity.pid ? "owned" : "yield";
      } catch {
        return "unknown";
      }
    };

    /**
     * Run one probe act with the full precondition chain. Returns the
     * comp.time delta, or null with the act recorded. A thrown delivery
     * or lost read sets `stopped` — the caller must not act again.
     */
    const probe = async (
      kind: RulerCalibrationAct["kind"],
      act: () => TimelineMouseDelivery,
      from: TimelinePoint,
      to: TimelinePoint,
    ): Promise<{ before: number | null; after: number | null; delta: number | null }> => {
      if (stopped !== null || actCount >= budget.maxActs || this.#now().getTime() >= budget.deadline) {
        if (stopped === null) {
          stopped = {
            code: "unavailable",
            reason: `calibration budget exhausted (acts ${actCount}/${budget.maxActs}, ` +
              `deadline ${budget.maxDurationMs}ms); stopping rather than exceeding the ` +
              "declared probe contract",
          };
        }
        recordAct(kind, from, to, "refused-budget");
        return { before: null, after: null, delta: null };
      }
      const top = ownedTopmost({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
      if (top !== "owned") {
        recordAct(kind, from, to, top === "yield" ? "skipped-yield" : "skipped-unreadable");
        return { before: null, after: null, delta: null };
      }
      try {
        requireSameTarget();
      } catch (error) {
        stopped = { code: "stale-locator", reason: errorText(error) };
        recordAct(kind, from, to, "failed");
        return { before: null, after: null, delta: null };
      }
      const beforeT = await Promise.resolve()
        .then(() => this.#readback.compTime(request.comp))
        .catch(() => null);
      if (beforeT === null || beforeT.comp !== request.comp) {
        // No oracle before the act — mutating without a measurable
        // pre-state is exactly what T02 forbids. Skip, don't post.
        recordAct(kind, from, to, "skipped-unreadable");
        return { before: null, after: null, delta: null };
      }
      // T01: fresh target proof AFTER the awaited read — the pane may
      // have moved while comp.time was in flight. Drift aborts; a
      // changed active comp means every later probe would measure the
      // wrong ruler, so the whole op stops rather than skipping on.
      try {
        requireSameTarget();
      } catch (error) {
        stopped = { code: "stale-locator", reason: errorText(error) };
        recordAct(kind, from, to, "failed");
        return { before: beforeT.frame, after: null, delta: null };
      }
      if (!(await activeCompOk())) {
        stopped = {
          code: "unavailable",
          reason:
            `the active comp changed during calibration (expected ` +
            `${JSON.stringify(request.comp)}); stopping rather than ` +
            "measuring a different ruler",
        };
        recordAct(kind, from, to, "skipped-target");
        return { before: beforeT.frame, after: null, delta: null };
      }
      const topAfter = ownedTopmost({
        x: (from.x + to.x) / 2,
        y: (from.y + to.y) / 2,
      });
      if (topAfter !== "owned") {
        recordAct(
          kind,
          from,
          to,
          topAfter === "yield" ? "skipped-yield" : "skipped-unreadable",
        );
        return { before: beforeT.frame, after: null, delta: null };
      }
      actCount += 1;
      let posted: boolean | void | TimelineDeliveryOutcome;
      try {
        posted = await act();
      } catch (error) {
        // Delivery outcome unknown — stop the whole op. No resend, no
        // further probes (T02).
        stopped = {
          code: "indeterminate",
          reason: `probe ${kind} delivery failed with unknown outcome: ${errorText(error)}`,
        };
        recordAct(kind, from, to, "failed");
        return { before: beforeT.frame, after: null, delta: null };
      }
      const delivery = normalizeDelivery(posted);
      if (delivery === "not-sent") {
        // Proven non-post: safe miss, the sweep may continue.
        recordAct(kind, from, to, "not-sent");
        return { before: beforeT.frame, after: null, delta: null };
      }
      if (delivery !== "posted") {
        // "partial"/"unknown": the gesture may have partially landed —
        // the effect is unproven, so the op stops rather than exploring
        // on top of an unknown state (T02). No blind retry.
        stopped = {
          code: "indeterminate",
          reason:
            `probe ${kind} delivery outcome is ${delivery}: the act may ` +
            "have partially landed; stopping rather than continuing " +
            "exploration on an unproven state",
        };
        recordAct(kind, from, to, delivery === "partial" ? "partial" : "failed");
        return { before: beforeT.frame, after: null, delta: null };
      }
      await this.#sleep(this.#calibration.settleMs);
      const afterT = await Promise.resolve()
        .then(() => this.#readback.compTime(request.comp))
        .catch(() => null);
      if (afterT === null || afterT.comp !== request.comp) {
        // Post-observation lost — the act's effect is unknown. Stop.
        stopped = {
          code: "indeterminate",
          reason: `probe ${kind} posted but the post-act comp.time read was lost; ` +
            "the outcome is unknown — no further acts",
        };
        recordAct(kind, from, to, "failed", null);
        return { before: beforeT.frame, after: null, delta: null };
      }
      const delta = afterT.frame - beforeT.frame;
      recordAct(kind, from, to, "posted", delta);
      return { before: beforeT.frame, after: afterT.frame, delta };
    };

    // Comp identity is proven by the session-scoped project item index
    // (#660 residual T01/T05), not by name: the first successful read
    // establishes `compItemIndex` and every later read must report the
    // SAME index — a same-name comp swap mid-op fails the check and
    // stops the calibration. A host that never reports itemIndex fails
    // every check, so the op refuses before its first probe.
    let compItemIndex: number | undefined;
    const activeCompOk = async (): Promise<boolean> => {
      try {
        const active = await this.#readback.activeComp?.();
        if (
          active === null ||
          active === undefined ||
          active.comp !== true ||
          active.name !== request.comp
        ) {
          return false;
        }
        const idx =
          typeof active.itemIndex === "number" && active.itemIndex > 0
            ? active.itemIndex
            : undefined;
        if (compItemIndex === undefined && idx !== undefined) {
          compItemIndex = idx;
        }
        return idx !== undefined && idx === compItemIndex;
      } catch {
        return false;
      }
    };

    let compInfo;
    try {
      compInfo = await this.#readback.comp(request.comp);
    } catch (error) {
      throw new TimelineError(
        "unavailable",
        `calibrate-ruler could not read comp.info for ${JSON.stringify(request.comp)}: ${errorText(error)}`,
        { cause: error },
      );
    }
    const durationFrames = compInfo.duration * compInfo.frameRate;
    if (!Number.isFinite(durationFrames) || durationFrames <= 0) {
      throw new TimelineError(
        "unavailable",
        `comp.info for ${JSON.stringify(request.comp)} reports a non-positive ` +
          `duration (${compInfo.duration}s at ${compInfo.frameRate}fps); ` +
          "the ruler axis cannot be scaled",
      );
    }
    if (!(await activeCompOk())) {
      return finish(
        "indeterminate",
        null,
        { rowsProbed: 0, hits: [], yielded: 0, slopes: [], frameAtClickX: null, acts, confirmDeltaFrames: null },
        { paneAxPath: identity.paneAxPath, rowAxPath: null, points: [] },
        {
          code: "unavailable",
          reason:
            `project.state does not report ${JSON.stringify(request.comp)} as the ` +
            "active comp with a stable item identity; the timeline pane may be " +
            "bound to a different (possibly same-name) comp — calibration " +
            "refuses rather than measuring the wrong ruler",
        },
      );
    }

    const paneFrame = identity.paneFrame;

    // --- Bounded ruler-only region (T03) -------------------------------
    // The ruler strip sits between the pane top and the topmost framed
    // row. Rows without frames cannot bound the region — refuse.
    let firstRowY: number;
    try {
      const rowFrames = this.#rows(this.#paneLocator)
        .map((row) => row.frame?.y)
        .filter((y): y is number => y !== undefined && Number.isFinite(y));
      if (rowFrames.length === 0) {
        throw new TimelineError(
          "unavailable",
          "the timeline pane exposes no framed rows; without a row bound " +
            "there is no provable ruler-only region, so calibration " +
            "refuses rather than sweeping arbitrary pane area",
        );
      }
      firstRowY = Math.min(...rowFrames);
    } catch (error) {
      throw asTimelineError(error);
    }
    const bandTop = paneFrame.y + 2;
    const bandBottom = Math.min(firstRowY - 2, paneFrame.y + paneFrame.height - 2);
    if (bandBottom - bandTop < CALIBRATION.yStep * 2) {
      return finish(
        "indeterminate",
        null,
        { rowsProbed: 0, hits: [], yielded: 0, slopes: [], frameAtClickX: null, acts, confirmDeltaFrames: null },
        { paneAxPath: identity.paneAxPath, rowAxPath: null, points: [] },
        {
          code: "unavailable",
          reason:
            `the ruler-only region between the pane top and the first ` +
            `row (${Math.round(bandTop)}–${Math.round(bandBottom)}pt) is ` +
            "too small to probe safely",
        },
      );
    }
    const band: number[] = [];
    for (let y = bandTop; y <= bandBottom; y += CALIBRATION.yStep) {
      band.push(y);
    }

    const sweepFromX = paneFrame.x + paneFrame.width * CALIBRATION.sweepFromFrac;
    const sweepToX = paneFrame.x + paneFrame.width * CALIBRATION.sweepToFrac;

    // --- Phase 1: comp.time-active y inside the bounded region ---------
    const hits: number[] = [];
    let rowsProbed = 0;
    let yielded = 0;
    let consecutiveUnsafe = 0;
    for (const y of band) {
      if (stopped !== null) break;
      rowsProbed += 1;
      const from: TimelinePoint = { x: sweepFromX, y };
      const to: TimelinePoint = { x: sweepToX, y };
      await probe("sweep", () => this.#mouse.drag!(from, to), from, to);
      const last = acts[acts.length - 1];
      if (last === undefined) continue;
      if (last.outcome === "posted" || last.outcome === "not-sent") {
        consecutiveUnsafe = 0;
        if (last.deltaFrames !== null && last.deltaFrames !== 0) {
          hits.push(y);
        }
      } else if (
        last.outcome === "skipped-yield" ||
        last.outcome === "skipped-unreadable"
      ) {
        // Foreign, unattributed or unmeasurable — never posted. The
        // consecutive-unsafe budget is monotonic across the whole op
        // (T03: no fallback reset).
        consecutiveUnsafe += 1;
        if (last.outcome === "skipped-yield") yielded += 1;
        if (consecutiveUnsafe >= CALIBRATION.consecutiveYieldAbort) {
          stopped = {
            code: "unavailable",
            reason:
              `${CALIBRATION.consecutiveYieldAbort} consecutive probes ` +
              "yielded to foreign, unattributed or unmeasurable targets; " +
              "the ruler strip is covered and cannot be isolated safely",
          };
        }
      }
      // "failed"/"refused-budget" set `stopped` inside probe(); the
      // loop-top check ends the sweep.
    }
    if (stopped !== null) {
      return finish(
        "indeterminate",
        null,
        { rowsProbed, hits, yielded, slopes: [], frameAtClickX: null, acts, confirmDeltaFrames: null },
        { paneAxPath: identity.paneAxPath, rowAxPath: null, points: [] },
        stopped,
      );
    }
    if (hits.length === 0) {
      const unreadable = acts.filter((a) => a.outcome === "skipped-unreadable").length;
      return finish(
        "indeterminate",
        null,
        { rowsProbed, hits, yielded, slopes: [], frameAtClickX: null, acts, confirmDeltaFrames: null },
        { paneAxPath: identity.paneAxPath, rowAxPath: null, points: [] },
        {
          code: "unavailable",
          reason:
            yielded > 0
              ? `no probed y moved comp.time and ${yielded} probes yielded to ` +
                "foreign windows; the ruler strip could not be isolated"
              : unreadable > 0 && unreadable === rowsProbed
                ? `all ${rowsProbed} probes lacked a readable pre/post ` +
                  "comp.time oracle; nothing was mutated but nothing was " +
                  "measured either"
                : `no probed y inside the ruler-only region moved comp.time ` +
                  `(${rowsProbed} rows); the timeline ruler mechanism is ` +
                  "absent or the pane is bound to a different comp",
        },
      );
    }
    const rulerY = Math.round((Math.min(...hits) + Math.max(...hits)) / 2);

    // --- Phase 2: consistent frames-per-px from directional slopes ------
    const axisFromX = paneFrame.x + paneFrame.width * CALIBRATION.axisFromFrac;
    const axisToX = paneFrame.x + paneFrame.width - CALIBRATION.axisInset;
    if (!(await activeCompOk())) {
      return finish(
        "indeterminate",
        null,
        { rowsProbed, hits, yielded, slopes: [], frameAtClickX: null, acts, confirmDeltaFrames: null },
        { paneAxPath: identity.paneAxPath, rowAxPath: null, points: [] },
        {
          code: "unavailable",
          reason: "the active comp changed during the y-sweep; aborting before slope probes",
        },
      );
    }
    const slopeForward = await probe(
      "slope",
      () => this.#mouse.drag!({ x: axisFromX, y: rulerY }, { x: axisToX, y: rulerY }),
      { x: axisFromX, y: rulerY },
      { x: axisToX, y: rulerY },
    );
    const slopeReverse = stopped === null
      ? await probe(
          "slope",
          () => this.#mouse.drag!({ x: axisToX, y: rulerY }, { x: axisFromX, y: rulerY }),
          { x: axisToX, y: rulerY },
          { x: axisFromX, y: rulerY },
        )
      : { before: null, after: null, delta: null };
    const slopeOf = (
      result: { delta: number | null },
      deltaPx: number,
    ): number | null => {
      if (result.delta === null || deltaPx === 0) return null;
      const slope = result.delta / deltaPx;
      return Number.isFinite(slope) && slope !== 0 ? slope : null;
    };
    const slopeSamples = [
      slopeOf(slopeForward, axisToX - axisFromX),
      slopeOf(slopeReverse, axisFromX - axisToX),
    ].filter((s): s is number => s !== null);
    const aimedSlope: TimelineOpRecord["aimedAt"] = {
      paneAxPath: identity.paneAxPath,
      rowAxPath: null,
      points: [
        { x: axisFromX, y: rulerY },
        { x: axisToX, y: rulerY },
      ],
    };
    if (stopped !== null) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX: null, acts, confirmDeltaFrames: null },
        aimedSlope, stopped);
    }
    if (slopeSamples.length < 2) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX: null, acts, confirmDeltaFrames: null },
        aimedSlope,
        {
          code: "unavailable",
          reason:
            "fewer than two directional slope probes produced a comp.time " +
            "delta; a single unexplained sample cannot establish " +
            "frames-per-px",
        });
    }
    const framesPerPx = slopeSamples.reduce((a, b) => a + b, 0) / slopeSamples.length;
    const spread = Math.max(...slopeSamples.map((s) => Math.abs(s - framesPerPx)));
    if (
      !Number.isFinite(framesPerPx) ||
      framesPerPx <= 0 ||
      spread / framesPerPx > CALIBRATION.slopeTolerance
    ) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX: null, acts, confirmDeltaFrames: null },
        aimedSlope,
        {
          code: "unavailable",
          reason:
            `slope samples are inconsistent or non-positive ` +
            `(${slopeSamples.map((s) => s.toFixed(4)).join(", ")}); ` +
            "contradictory measurements fail closed rather than averaging away",
        });
    }

    // --- Phase 3: click anchor + independent confirming click (T04) -----
    const clickX1 = axisFromX + (axisToX - axisFromX) * CALIBRATION.confirmFromFrac;
    const clickX2 = axisFromX + (axisToX - axisFromX) * CALIBRATION.confirmToFrac;
    const aimedAt: TimelineOpRecord["aimedAt"] = {
      paneAxPath: identity.paneAxPath,
      rowAxPath: null,
      points: [
        { x: axisFromX, y: rulerY },
        { x: axisToX, y: rulerY },
        { x: clickX1, y: rulerY },
        { x: clickX2, y: rulerY },
      ],
    };
    if (!(await activeCompOk())) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX: null, acts, confirmDeltaFrames: null },
        aimedAt,
        { code: "unavailable", reason: "the active comp changed before the origin click" });
    }
    const anchor = await probe(
      "click",
      () => this.#mouse.click!(clickX1, rulerY),
      { x: clickX1, y: rulerY },
      { x: clickX1, y: rulerY },
    );
    if (stopped !== null) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX: null, acts, confirmDeltaFrames: null },
        aimedAt, stopped);
    }
    // A click that did not move comp.time cannot anchor the origin.
    if (anchor.after === null || anchor.delta === null || anchor.delta === 0) {
      const notSent = acts[acts.length - 1]?.outcome === "not-sent";
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX: null, acts, confirmDeltaFrames: null },
        aimedAt,
        {
          code: "unavailable",
          reason: notSent
            ? "the origin click was a proven non-post; the time origin cannot be anchored"
            : "the origin click did not move comp.time; the post-click frame " +
              "cannot anchor the time origin",
        });
    }
    const frameAtClickX = anchor.after;
    const originX = clickX1 - frameAtClickX / framesPerPx;
    if (!Number.isFinite(originX)) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX, acts, confirmDeltaFrames: null },
        aimedAt,
        { code: "unavailable", reason: "the measured time origin is not finite" });
    }

    const confirm = await probe(
      "click",
      () => this.#mouse.click!(clickX2, rulerY),
      { x: clickX2, y: rulerY },
      { x: clickX2, y: rulerY },
    );
    if (stopped !== null) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX, acts, confirmDeltaFrames: null },
        aimedAt, stopped);
    }
    const predictedFrame = (clickX2 - originX) * framesPerPx;
    const confirmDelta =
      confirm.after === null ? null : Math.abs(confirm.after - predictedFrame);
    const confirmDeltaOk =
      confirmDelta !== null &&
      confirmDelta <= CALIBRATION.confirmToleranceFrames;
    if (confirm.after === null || !confirmDeltaOk) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX, acts, confirmDeltaFrames: confirmDelta },
        aimedAt,
        {
          code: "unavailable",
          reason:
            confirm.after === null
              ? "the confirming click produced no readable comp.time; " +
                "the anchor is unverified"
              : `the confirming click observed frame ${confirm.after} but the ` +
                `anchor predicts ${predictedFrame.toFixed(2)} ` +
                `(delta ${(confirmDelta ?? Number.NaN).toFixed(2)} > ±${CALIBRATION.confirmToleranceFrames}); ` +
                "the measured mapping is inconsistent — failing closed",
        });
    }

    // --- Emit geometry clipped to the pane (T05 provenance) ------------
    const candidate = {
      x: originX,
      y: rulerY - CALIBRATION.rulerHeight / 2,
      width: durationFrames / framesPerPx,
      height: CALIBRATION.rulerHeight,
    };
    const ix = Math.max(candidate.x, paneFrame.x);
    const iy = Math.max(candidate.y, paneFrame.y);
    const ir = Math.min(candidate.x + candidate.width, paneFrame.x + paneFrame.width);
    const ib = Math.min(candidate.y + candidate.height, paneFrame.y + paneFrame.height);
    const iw = ir - ix;
    const ih = ib - iy;
    if (iw < 20 || ih < 4) {
      return finish("indeterminate", null,
        { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX, acts, confirmDeltaFrames: confirmDelta },
        aimedAt,
        {
          code: "unavailable",
          reason:
            `the measured ruler axis does not intersect the pane frame ` +
            `with usable area (visible ${Math.round(iw)}x${Math.round(ih)}pt); ` +
            "the timeline may be scrolled or zoomed past the comp",
        });
    }
    const ruler: TimelineRulerGeometry = {
      frame: { x: ix, y: iy, width: iw, height: ih },
      startFrame: (ix - originX) * framesPerPx,
      endFrame: (ir - originX) * framesPerPx,
      provenance: {
        pid: identity.pid,
        paneAxPath: identity.paneAxPath,
        comp: request.comp,
        // compItemIndex is established by the first activeCompOk and
        // enforced identical thereafter — defined by the time the op
        // reaches emit (every check would have failed otherwise).
        compItemIndex: compItemIndex ?? 0,
        windowId: identity.windowId,
        paneFrame: identity.paneFrame,
        compSignature: {
          duration: compInfo.duration,
          frameRate: compInfo.frameRate,
        },
        calibratedAt: this.#now().toISOString(),
      },
    };
    return finish("performed", ruler,
      { rowsProbed, hits, yielded, slopes: slopeSamples, frameAtClickX, acts, confirmDeltaFrames: confirmDelta },
      aimedAt, null);
  }

  /**
   * Scrub the timeline: drag on the ruler so the current-time indicator
   * lands on `request.frame`. GUI act (`mouse-drag`) + DOM oracle
   * (`comp.time` within ±toleranceFrames, default ±1 per the spec AC).
   * Bounded wait; deadline → `indeterminate` record, never a resend.
   *
   * `request.ruler` is optional (#603): absent runs the gated
   * `calibrate-ruler` op first — which refuses under the current
   * A-SAFETY disposition — so the permitted path is still
   * caller-supplied geometry. A supplied rect that drifted out of the
   * pane is `stale-locator`; the recalibration rule is to re-run
   * `calibrateRuler`, never to reuse or nudge the stale rect.
   *
   * Before the scrub drag posts, two bounded opposite ruler probes
   * re-measure the live frames-per-px slope (#603 residual): drags are
   * delta-semantic, so slope freshness is what zoom/scroll can break
   * without tripping any provenance field. Measured-vs-claimed
   * disagreement refuses `stale-locator` before the act; the measured
   * slope then computes the drag's exact dx.
   */
  async scrub(request: ScrubRequest): Promise<ScrubResult> {
    const op: TimelineOperation = "scrub";
    this.#requireMutationAllowed(op);
    this.#requireChannel(op, "drag");
    if (!Number.isFinite(request.frame)) {
      throw new TypeError("scrub frame must be a finite number");
    }

    let resolution = this.#resolve();
    this.#requireOwned(resolution, op);
    let ruler = request.ruler;
    if (ruler === undefined) {
      const calibrated = await this.calibrateRuler({ comp: request.comp });
      if (calibrated.ruler === null) {
        throw new TimelineError(
          calibrated.refusal?.code ?? "unavailable",
          `scrub could not resolve ruler geometry for ${JSON.stringify(request.comp)}: ` +
            `${calibrated.refusal?.reason ?? "calibration produced no ruler"}; ` +
            "supply request.ruler from a measured calibrateRuler result",
        );
      }
      ruler = calibrated.ruler;
      // T05: re-resolve AFTER calibration — the pane, pid and comp the
      // geometry was measured against must still be the live target.
      // Pre-calibration pane frames are never reused for the drag.
      resolution = this.#resolve();
      this.#requireOwned(resolution, op);
    }
    // T05 freshness, checkpoint 1: the geometry's provenance must bind
    // to the live target — pid, pane axPath, comp name AND item index,
    // window identity, pane frame, comp.info signature. Absent
    // provenance is refused: omission is not a permission path.
    await this.#requireFreshRuler(resolution, ruler, request.comp);
    this.#requireRulerInsidePane(resolution.target.surface.frame, ruler);

    // --- Live-slope re-verification (#603 residual) -------------------
    // Provenance binds pid/pane/comp/window/frame/signature, but no
    // readback exposes timeline zoom/scroll: a same-comp zoom leaves
    // every checked field identical while moving the frame→x map. The
    // ruler drag is delta-semantic (the #509 PoC measurement: a drag of
    // dx points moves comp.time by dx * frames-per-px), so freshness
    // reduces to the live slope. Two bounded opposite probes re-measure
    // it immediately before dispatch; each measured delta is compared
    // against the claimed geometry's prediction and disagreement refuses
    // `stale-locator` BEFORE the scrub drag posts. The measured slope —
    // not the claimed one — computes the scrub drag's dx, so landing
    // accuracy does not depend on the caller's geometry being current.
    const y = ruler.frame.y + ruler.frame.height / 2;
    const probePX = ruler.frame.x + ruler.frame.width * AXIS_PROBE_A_FRAC;
    const probeQX = ruler.frame.x + ruler.frame.width * AXIS_PROBE_B_FRAC;
    const probeDx = probeQX - probePX;
    const spanFrames = ruler.endFrame - ruler.startFrame;
    const claimedFpp = spanFrames / ruler.frame.width;
    const probeTolerance =
      this.#postcondition.toleranceFrames + Math.abs(claimedFpp) * AXIS_PROBE_X_SLACK_PX;

    const postedPoints: TimelinePoint[] = [];
    const axisProbes: {
      fromX: number;
      toX: number;
      deltaFrames: number;
      framesPerPx: number;
    }[] = [];
    const finish = (
      verdict: TimelineVerdict,
      refusal: { code: TimelineErrorCode; reason: string } | null,
      observedFrame: number | null,
      withinTolerance: boolean | null,
      frameBeforeScrub: number | null,
    ): ScrubResult => ({
      ...this.#record(
        "timeline.scrub",
        resolution,
        { paneAxPath: resolution.pane.path, rowAxPath: null, points: postedPoints },
        verdict,
        refusal,
      ),
      requestedFrame: request.frame,
      observedFrame,
      toleranceFrames: this.#postcondition.toleranceFrames,
      withinTolerance,
      ...(axisProbes.length === 0
        ? {}
        : {
            axis: {
              probes: axisProbes.map((p) => ({ ...p })),
              framesPerPx: axisProbes.reduce((a, p) => a + p.framesPerPx, 0) /
                axisProbes.length,
              claimedFramesPerPx: claimedFpp,
              frameBeforeScrub,
            },
          }),
    });

    if (
      !Number.isFinite(probeDx) ||
      Math.abs(probeDx) < AXIS_PROBE_MIN_SPAN_PX
    ) {
      return finish(
        "refused",
        {
          code: "unavailable",
          reason:
            "the ruler rect is too narrow to place two discriminating " +
            "axis probes; the live frames-per-px cannot be verified — " +
            "re-run calibrateRuler on a wider pane",
        },
        null,
        null,
        null,
      );
    }

    // First successful comp.time read after each probe drag; the bounded
    // wait throws `unavailable` when the oracle never answers.
    const readFrameOnce = async (): Promise<number> => {
      const wait = await this.#waitForPostcondition(
        () => this.#readback.compTime(request.comp),
        () => true,
      );
      const frame = wait.last?.frame;
      if (frame === undefined || !Number.isFinite(frame)) {
        throw new TimelineError(
          "unavailable",
          "comp.time answered without a finite frame during axis verification",
        );
      }
      return frame;
    };

    // Probe pair: P→Q then Q→P. Opposite directions cancel the playhead
    // displacement when the axis is linear, and a forward/reverse slope
    // disagreement is itself drift evidence.
    let frameNow: number | null = null;
    let probeResults: { dx: number; delta: number }[] = [];
    try {
      const baseline = await readFrameOnce();
      frameNow = baseline;
      // Freshness checkpoint after the awaited baseline read — the same
      // drift window the pre-dispatch checkpoint covers: pane/comp
      // drift during the read must not let probes measure a moved
      // target. Nothing has posted yet, so a throw stays a clean refuse.
      resolution = this.#resolve();
      this.#requireOwned(resolution, op);
      await this.#requireFreshRuler(resolution, ruler, request.comp);
      const legs: { fromX: number; toX: number }[] = [
        { fromX: probePX, toX: probeQX },
        { fromX: probeQX, toX: probePX },
      ];
      probeResults = [];
      for (const leg of legs) {
        await this.#post("drag", () =>
          this.#mouse.drag!({ x: leg.fromX, y }, { x: leg.toX, y }),
        );
        postedPoints.push({ x: leg.fromX, y }, { x: leg.toX, y });
        await this.#sleep(this.#postcondition.intervalMs);
        const after = await readFrameOnce();
        const delta = after - frameNow;
        probeResults.push({ dx: leg.toX - leg.fromX, delta });
        axisProbes.push({
          fromX: leg.fromX,
          toX: leg.toX,
          deltaFrames: delta,
          framesPerPx: delta / (leg.toX - leg.fromX),
        });
        frameNow = after;
      }
    } catch (error) {
      if (!(error instanceof TimelineError)) {
        throw error;
      }
      if (postedPoints.length === 0 && axisProbes.length === 0) {
        throw error;
      }
      // A probe drag already posted or the baseline read was lost after
      // posting: the playhead may have moved and the slope is unverified
      // — record indeterminate, never resend.
      return finish(
        "indeterminate",
        { code: error.code, reason: error.message },
        frameNow,
        null,
        null,
      );
    }
    // frameNow is always set here: the catch above returns or rethrows.
    const frameBeforeScrub = frameNow;

    // Every probe delta must match the claimed prediction within
    // tolerance; two points pinning the same slope is the freshness
    // proof. A zero measured slope means the strip did not respond.
    const measuredSlopes = probeResults.map((p) => p.delta / p.dx);
    const slopesUsable = measuredSlopes.every((s) => Number.isFinite(s) && s !== 0);
    if (!slopesUsable) {
      return finish(
        "refused",
        {
          code: "unavailable",
          reason:
            "the axis probes produced no measurable frames-per-px " +
            `(deltas ${probeResults.map((p) => p.delta).join(", ")} over ` +
            `${probeResults.map((p) => p.dx).join(", ")}px); the ruler ` +
            "strip may not be the scrub surface — nothing further was posted",
        },
        frameBeforeScrub,
        null,
        null,
      );
    }
    const measuredFpp = measuredSlopes.reduce((a, s) => a + s, 0) / measuredSlopes.length;
    const slopeDisagreements = probeResults
      .map((p, i) => ({
        predicted: p.dx * claimedFpp,
        measured: p.delta,
        drift: Math.abs(p.delta - p.dx * claimedFpp),
        slope: measuredSlopes[i]!,
      }))
      .filter((d) => d.drift > probeTolerance || Math.sign(d.slope) !== Math.sign(claimedFpp));
    if (slopeDisagreements.length > 0) {
      return finish(
        "refused",
        {
          code: "stale-locator",
          reason:
            `the live ruler slope disagrees with the supplied geometry ` +
            `(measured ${measuredSlopes.map((s) => s.toFixed(4)).join("/")} fpx vs ` +
            `claimed ${claimedFpp.toFixed(4)} fpx, tolerance ` +
            `${probeTolerance}f per probe); timeline zoom or scroll ` +
            "drifted since calibration — re-run calibrateRuler",
        },
        frameBeforeScrub,
        null,
        null,
      );
    }

    // The measured slope decides the scrub drag's dx: landing =
    // frameBeforeScrub + dx * measuredFpp (delta semantics). A frame
    // whose required dx exceeds the ruler width cannot be reached in
    // one gesture — refuse before posting rather than clamp short.
    const frameDelta = request.frame - frameBeforeScrub;
    const tolerance = this.#postcondition.toleranceFrames;
    if (Math.abs(frameDelta) > tolerance) {
      const dxNeeded = frameDelta / measuredFpp;
      const lo = ruler.frame.x + 0.5;
      const hi = ruler.frame.x + ruler.frame.width - 0.5;
      if (!Number.isFinite(dxNeeded) || Math.abs(dxNeeded) > hi - lo) {
        return finish(
          "refused",
          {
            code: "not-found",
            reason:
              `frame ${request.frame} needs a ${dxNeeded.toFixed(1)}px scrub ` +
              `from frame ${frameBeforeScrub} but the ruler spans only ` +
              `${(hi - lo).toFixed(1)}px; the requested position is not ` +
              "reachable in one gesture — nothing further was posted",
          },
          frameBeforeScrub,
          null,
          frameBeforeScrub,
        );
      }
      // Anchor the exact-dx pair to the strip edge in the drag
      // direction; fractional dx is honest — clamping either end would
      // silently change the landing frame.
      const fromX = dxNeeded >= 0 ? lo : hi + dxNeeded;
      const toX = dxNeeded >= 0 ? lo + dxNeeded : hi;
      // Final freshness checkpoint after all probe awaits, immediately
      // before the scrub drag posts. The probes already posted, so a
      // drift here is a recorded refusal, not a thrown one.
      try {
        resolution = this.#resolve();
        this.#requireOwned(resolution, op);
        await this.#requireFreshRuler(resolution, ruler, request.comp);
      } catch (error) {
        if (error instanceof TimelineError) {
          return finish(
            "refused",
            { code: error.code, reason: error.message },
            frameBeforeScrub,
            null,
            frameBeforeScrub,
          );
        }
        throw error;
      }
      const from: TimelinePoint = { x: fromX, y };
      const to: TimelinePoint = { x: toX, y };
      postedPoints.push(from, to);
      await this.#post("drag", () => this.#mouse.drag!(from, to));
    }
    // |frameDelta| <= tolerance: the indicator is already within the
    // spec tolerance — no act is posted (a zero-length drag would be a
    // click, which is absolute-semantic and must not fire here).
    const wait = await this.#waitForPostcondition(
      () => this.#readback.compTime(request.comp),
      (t: CompTime) => Math.abs(t.frame - request.frame) <= tolerance,
    );
    const observedFrame = wait.last?.frame ?? null;
    const withinTolerance =
      observedFrame === null ? null : Math.abs(observedFrame - request.frame) <= tolerance;
    const met = wait.met && withinTolerance === true;

    return finish(
      met ? "performed" : "indeterminate",
      met
        ? null
        : {
            code: "indeterminate",
            reason:
              `the drag was posted on the verified slope but comp.time did ` +
              `not reach frame ${request.frame} within ${this.#postcondition.timeoutMs}ms ` +
              `(last observed ${observedFrame === null ? "none" : observedFrame}); ` +
              "no resend was attempted",
          },
      observedFrame,
      withinTolerance,
      frameBeforeScrub,
    );
  }

  /**
   * Click a visible timeline row (layer or property). The row is located
   * by text + optional ordinal — two matches refuse `ambiguous-target`,
   * a drifted ordinal refuses `stale-locator`. The oracle is the DOM
   * selection readback named by `verify` (`LayerInfo.selected` or
   * `PropertyInfo.selected`).
   */
  async selectRow(request: SelectRowRequest): Promise<SelectRowResult> {
    const op: TimelineOperation = "select-row";
    this.#requireMutationAllowed(op);
    this.#requireChannel(op, "click");

    const resolution = this.#resolve();
    this.#requireOwned(resolution, op);

    // The oracle channel must exist before the click — a selection act
    // with no readback would be unverifiable GUI mutation.
    const verify = request.verify;
    const readSelection = (): Promise<boolean | null> | boolean | null => {
      if (verify.kind === "layer") {
        return Promise.resolve(this.#readback.layers(verify.comp)).then((layers) => {
          const layer = layers.find((l) => l.name === verify.layer);
          return layer === undefined ? null : layer.selected;
        });
      }
      return Promise.resolve(
        this.#readback.property(verify.comp, verify.layer, verify.path),
      ).then((property) => property.selected ?? null);
    };

    const rows = this.#rows(this.#paneLocator);
    const row = this.#matchRow(rows, request.row);
    const frame = this.#requireRowFrame(row, `row ${JSON.stringify(request.row.text)}`);
    const point = centerOf(frame);

    await this.#post("click", () => this.#mouse.click!(point.x, point.y));

    const wait = await this.#waitForPostcondition(readSelection, (v) => v === true);
    const observedSelected = wait.last ?? null;
    const met = wait.met && observedSelected === true;

    const record = this.#record(
      "timeline.select-row",
      resolution,
      {
        paneAxPath: resolution.pane.path,
        rowAxPath: row.axPath,
        points: [point],
      },
      met ? "performed" : "indeterminate",
      met
        ? null
        : {
            code: "indeterminate",
            reason:
              `the row click was posted but the selection readback did not ` +
              `report selected within ${this.#postcondition.timeoutMs}ms ` +
              `(last observed ${observedSelected === null ? "unreadable" : observedSelected}); ` +
              "no resend was attempted",
          },
    );
    return {
      ...record,
      row: { text: row.text, ordinal: row.ordinal, axPath: row.axPath },
      observedSelected,
    };
  }

  /**
   * Navigate to a keyframe. `via: "click"` clicks the diamond on the
   * property row at the key's ruler position; `via: "navigator-*"` clicks
   * the recorded navigator arrow and the oracle expects the *adjacent*
   * key relative to the pre-act `comp.time`. The oracle is `comp.time`
   * landing within tolerance of the expected key frame, plus the
   * property/keyframe enumeration taken before the act.
   */
  async navigateToKeyframe(
    request: NavigateKeyframeRequest,
  ): Promise<NavigateKeyframeResult> {
    const op: TimelineOperation = "navigate-keyframe";
    this.#requireMutationAllowed(op);

    const resolution = this.#resolve();
    this.#requireOwned(resolution, op);

    // Observe-class precondition: the comp, the property and the key
    // must exist before any GUI act is considered.
    const comp = await this.#readback.comp(request.comp);
    const property = await this.#readback.property(
      request.comp,
      request.layer,
      request.path,
    );
    const keyframes = property.keyframes ?? [];
    if (keyframes.length === 0) {
      throw new TimelineError(
        "not-found",
        `property "${request.path.join(" › ")}" on layer "${request.layer}" ` +
          "has no keyframes to navigate to",
      );
    }

    let key: { readonly index: number; readonly time: number };
    if ("index" in request.key) {
      const index = request.key.index;
      const found = keyframes.find((k) => k.index === index);
      if (found === undefined) {
        throw new TimelineError(
          "not-found",
          `keyframe index ${index} does not exist on the property ` +
            `(${keyframes.length} keyframe(s) enumerated)`,
        );
      }
      key = found;
    } else {
      const targetSeconds = request.key.time;
      const found = keyframes.find(
        (k) => Math.abs(k.time - targetSeconds) <= 1 / comp.frameRate / 2,
      );
      if (found === undefined) {
        throw new TimelineError(
          "not-found",
          `no keyframe at time ${targetSeconds}s on the property ` +
            `(${keyframes.length} keyframe(s) enumerated)`,
        );
      }
      key = found;
    }
    const keyFrame = key.time * comp.frameRate;

    let point: TimelinePoint;
    let aimedRowAxPath: string | null = null;
    let expectedFrame = keyFrame;

    if (request.via === "click") {
      this.#requireChannel(op, "click");
      if (request.ruler === undefined) {
        throw new TypeError('via "click" requires ruler geometry');
      }
      this.#requireRulerInsidePane(
        resolution.target.surface.frame,
        request.ruler,
      );
      // Locate the property row: the caller's locator, or the row whose
      // text is the property's display name.
      const locator: TimelineRowLocator = request.row ?? {
        text: property.name,
      };
      const rows = this.#rows(this.#paneLocator);
      const row = this.#matchRow(rows, locator);
      const frame = this.#requireRowFrame(row, `property row ${JSON.stringify(locator.text)}`);
      aimedRowAxPath = row.axPath;
      const keyX = this.#frameToX(request.ruler, keyFrame);
      point = { x: keyX, y: frame.y + frame.height / 2 };
    } else {
      this.#requireChannel(op, "click");
      if (request.navigator?.axPath === undefined) {
        throw new TypeError(
          `via "${request.via}" requires navigator.axPath — the recorded ` +
            "axPath of the navigator arrow inside the pane's walked tree",
        );
      }
      const node = resolveAxPath(resolution.tree, request.navigator.axPath);
      if (node === null || node === resolution.tree) {
        throw new TimelineError(
          "stale-locator",
          `the recorded navigator axPath "${request.navigator.axPath}" no ` +
            "longer resolves inside the walked pane tree; re-walk",
        );
      }
      if (node.frame === null) {
        throw new TimelineError(
          "unproven",
          `the navigator node (axPath ${node.path}) exposes no AX frame; ` +
            "it cannot be clicked honestly",
        );
      }
      point = centerOf(node.frame);

      // The expected landing is the adjacent key relative to the
      // pre-act current time — computed from the DOM oracle, recorded
      // as requested-vs-observed evidence.
      const before = await this.#readback.compTime(request.comp);
      const currentSeconds = before.time;
      const ordered = [...keyframes].sort((a, b) => a.time - b.time);
      const epsilon = 1 / comp.frameRate / 2;
      const adjacent =
        request.via === "navigator-previous"
          ? [...ordered].reverse().find((k) => k.time < currentSeconds - epsilon)
          : ordered.find((k) => k.time > currentSeconds + epsilon);
      if (adjacent === undefined) {
        throw new TimelineError(
          "not-found",
          `no ${request.via === "navigator-previous" ? "previous" : "next"} ` +
            `keyframe relative to comp time ${currentSeconds}s`,
        );
      }
      key = adjacent;
      expectedFrame = adjacent.time * comp.frameRate;
    }

    await this.#post("click", () => this.#mouse.click!(point.x, point.y));

    const tolerance = this.#postcondition.toleranceFrames;
    const wait = await this.#waitForPostcondition(
      () => this.#readback.compTime(request.comp),
      (t: CompTime) => Math.abs(t.frame - expectedFrame) <= tolerance,
    );
    const observedFrame = wait.last?.frame ?? null;
    const withinTolerance =
      observedFrame === null
        ? null
        : Math.abs(observedFrame - expectedFrame) <= tolerance;
    const met = wait.met && withinTolerance === true;

    const record = this.#record(
      "timeline.navigate-keyframe",
      resolution,
      {
        paneAxPath: resolution.pane.path,
        rowAxPath: aimedRowAxPath,
        points: [point],
      },
      met ? "performed" : "indeterminate",
      met
        ? null
        : {
            code: "indeterminate",
            reason:
              `the keyframe navigation was posted but comp.time did not land ` +
              `on key ${key.index} (frame ${expectedFrame}) within ` +
              `${this.#postcondition.timeoutMs}ms ` +
              `(last observed ${observedFrame === null ? "none" : observedFrame}); ` +
              "no resend was attempted",
          },
    );
    return {
      ...record,
      key: { index: key.index, time: key.time },
      expectedFrame,
      observedFrame,
      toleranceFrames: tolerance,
      withinTolerance,
    };
  }

  /**
   * The observe-class half: the pane's visible row identities, for
   * callers building `TimelineRowLocator`s. Never mutates.
   */
  rows(): ReturnType<DockedPaneObserver["rows"]> {
    try {
      return this.#pane.rows(this.#paneLocator);
    } catch (error) {
      throw asTimelineError(error);
    }
  }
}
