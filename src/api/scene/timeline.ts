/**
 * Public timeline API (#364, `specs/workspace-editing.md` §3 W2).
 *
 * `ae.timeline(locator)` resolves the Timeline docked pane of the owned
 * After Effects instance and returns a `Timeline` handle whose ops run
 * the W2 contract: GUI act (mouse drag/click delivered to a re-verified
 * pane frame) + DOM readback oracle (`comp.time`, `LayerInfo.selected`,
 * `PropertyInfo.selected`/`keyframes` — the #359 host readbacks).
 *
 * Honesty rules carried from `ae.panel()`/`ae.dockedPane()`:
 *
 *   - No owned, attested target → construction throws `TimelineError`
 *     `unavailable`; there is no honest pane to act on.
 *   - macOS only in this slice. Windows reports `unsupported`.
 *   - `scrub` is a permitted `mutate-gui` class under the scoped
 *     2026-12-03 A-SAFETY disposition
 *     (`docs/gui-supervision-safety-gates.md`, timeline mutation
 *     section); `selectRow`/`navigateKeyframe` stay gated until their
 *     DOM oracles have real-host verification — see
 *     `timelineCapabilities()`.
 *   - `scrub`'s drag vehicle is the compiled `input-drag` helper
 *     (#422's CGEvent segments, composed with per-segment topmost
 *     census checks); when the helpers are not built the op reports
 *     `unsupported` at preflight even if the gate were opened.
 *   - `rows()` is observe-class and runs wherever an owned target is
 *     attested.
 */

import {
  DockedPaneObserver,
} from "../../panels/docked/observer.js";
import type {
  DockedPaneLocator,
} from "../../panels/docked/resolve.js";
import {
  TimelineController,
  type TimelineControllerOptions,
  type TimelineMutationGate,
  type TimelineOperation,
  type TimelinePostcondition,
} from "../../timeline/controller.js";
import { timelineMutationGate } from "../../timeline/gate.js";
import {
  darwinDragChannels,
  darwinSegmentedDrag,
  sessionInputExec,
  type DarwinDragChannels,
} from "../../input/darwin.js";
import { ensureDarwinInputHelpers } from "./input.js";
import { runInSession } from "../../driver/runtime/mac-session.js";
import {
  topmostWindowAtPoint,
  windowServerCensus,
} from "../../platform/darwin/observe/window-census.js";
import {
  TimelineError,
  type CalibrateRulerRequest,
  type CalibrateRulerResult,
  type NavigateKeyframeRequest,
  type NavigateKeyframeResult,
  type ScrubRequest,
  type ScrubResult,
  type SelectRowRequest,
  type SelectRowResult,
  type TimelineMouseOps,
  type TimelineReadback,
} from "../../timeline/types.js";
import type {
  DockedPaneRow,
} from "../../panels/docked/ax-node.js";
import type {
  CompInfo,
  CompTime,
  LayerInfo,
  ProjectState,
  PropertyInfo,
} from "../types.js";
import type { GuiObservationTarget } from "../lifecycle/gui-state.js";
import {
  censusRunnerInSession,
  MacGuiRecovery,
  type GuiRecoveryOptions,
} from "../../driver/recover/gui-recovery.js";
import type { Session } from "../lifecycle/session.js";
import { observeOp, type OpTelemetry } from "../../observability/telemetry.js";
import {
  macDockedPaneOps,
  type DockedPaneSeams,
} from "../dialogs/docked-pane.js";

export type {
  CalibrateRulerRequest,
  CalibrateRulerResult,
  NavigateKeyframeRequest,
  NavigateKeyframeResult,
  RulerCalibrationEvidence,
  ScrubRequest,
  ScrubResult,
  SelectRowRequest,
  SelectRowResult,
  TimelineErrorCode,
  TimelineKeyTarget,
  TimelineKeyframeVia,
  TimelineMouseOps,
  TimelineOpRecord,
  TimelinePoint,
  TimelineRulerGeometry,
  TimelineRowLocator,
  TimelineRowVerify,
  TimelineVerdict,
} from "../../timeline/types.js";
export { TimelineError } from "../../timeline/types.js";
export {
  compFrameAtX,
  rulerGeometryForRect,
  type TimelineRulerAxis,
} from "../../timeline/ruler-geometry.js";
export type { TimelineMutationGate, TimelineOperation, TimelinePostcondition };

/** Per-capability honesty record for `ae.timelineCapabilities()`. */
export type TimelineCapability = {
  readonly support: "implemented" | "partial" | "unsupported" | "unavailable";
  /** Strongest evidence level, in the repo's verification taxonomy. */
  readonly verification:
    | "implemented"
    | "automated test"
    | "fake/mock only"
    | "verified on real host";
  readonly reason: string | null;
};

/** What this build can do with the timeline on this platform. */
export type TimelineCapabilities = {
  readonly platform: "darwin" | "win32";
  readonly rows: TimelineCapability;
  readonly scrub: TimelineCapability;
  readonly calibrateRuler: TimelineCapability;
  readonly selectRow: TimelineCapability;
  readonly navigateKeyframe: TimelineCapability;
};

const VERIFICATION: TimelineCapability["verification"] = "automated test";

/**
 * What this build supports for timeline ops on `platform`. Windows is
 * deliberately all-unsupported; on macOS the observe surface is
 * implemented, `scrub` is permitted under the scoped A-SAFETY
 * disposition (real-host channel proof exists at PoC level; the
 * production-path e2e is still outstanding), and `selectRow` /
 * `navigateKeyframe` report `unavailable` behind the still-closed
 * gate.
 */
export function timelineCapabilities(platform: NodeJS.Platform): TimelineCapabilities {
  if (platform !== "darwin") {
    const unsupported: TimelineCapability = {
      support: "unsupported",
      verification: "implemented",
      reason:
        "timeline operations are implemented for macOS only in this slice; " +
        "no Windows timeline vehicle exists or is verified",
    };
    return {
      platform: platform === "win32" ? "win32" : "darwin",
      rows: unsupported,
      scrub: unsupported,
      calibrateRuler: unsupported,
      selectRow: unsupported,
      navigateKeyframe: unsupported,
    };
  }
  return {
    platform: "darwin",
    rows: {
      support: "implemented",
      verification: VERIFICATION,
      reason:
        "observe-class pane row enumeration via the #361 bounded AX walk; " +
        "real-host AX fidelity of timeline rows is unverified (spec §11)",
    },
    scrub: {
      support: "implemented",
      verification: VERIFICATION,
      reason:
        "mutate-gui class permitted for scrub only by the scoped " +
        "2026-12-03 A-SAFETY disposition " +
        "(docs/gui-supervision-safety-gates.md §timeline mutation): " +
        "session/hid-tap CGEvent drag moved comp.time on real AE 2027 " +
        "in both the manual channel matrix and the automated " +
        "calibrate run (outcome=calibrated). The production-path " +
        "real-host e2e is still outstanding, so verification stays " +
        "automated test; the drag vehicle is the compiled input-drag " +
        "helper's segmented CGEvent path with per-segment topmost " +
        "census abort",
    },
    calibrateRuler: {
      support: "unavailable",
      verification: VERIFICATION,
      reason:
        "mutate-gui class still gated off by timelineMutationGate() — " +
        "the 2026-12-03 A-SAFETY disposition permitted scrub only; " +
        "calibrate-ruler's exploratory probe drags await disposition " +
        "covering the probe class (issue #603). The comp.time-guided " +
        "algorithm is implemented and automated-tested under the #660 " +
        "hardened contract (bounded ruler-only region, per-act positive " +
        "ownership, typed delivery outcomes, monotonic budgets, " +
        "dual-slope + confirming-click validation, provenance-bound " +
        "freshness); supplying ScrubRequest.ruler remains the permitted " +
        "path",
    },
    selectRow: {
      support: "unavailable",
      verification: VERIFICATION,
      reason:
        "mutate-gui class still gated off by timelineMutationGate() — " +
        "the 2026-12-03 A-SAFETY disposition permitted scrub only; " +
        "select-row awaits real-host verification of its DOM selection " +
        "oracle (spec §11, issue #603)",
    },
    navigateKeyframe: {
      support: "unavailable",
      verification: VERIFICATION,
      reason:
        "mutate-gui class still gated off by timelineMutationGate() — " +
        "the 2026-12-03 A-SAFETY disposition permitted scrub only; " +
        "navigate-keyframe awaits real-host verification of its " +
        "keyframe-landing oracle (spec §11, issue #603)",
    },
  };
}

/** Seams the production adapter needs; mirrors `DockedPaneSeams`. */
export type TimelineSeams = DockedPaneSeams & {
  /** Mutation gate override — production falls back to the A-SAFETY gate, which refuses. */
  readonly authorizeMutation?: TimelineMutationGate;
  readonly postcondition?: TimelinePostcondition;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => Date;
  readonly newOperationId?: () => string;
  /** Compiled input-helper directory override (tests). */
  readonly helpersDir?: string;
  /**
   * Drag-channel override — production composes the compiled
   * `input-drag` helper's press/move/release segments; tests inject a
   * fake. Unset builds the real vehicle when `helpersDir` (or the
   * discovered helper dir) provides it, and leaves `drag` absent —
   * `unsupported` at preflight — when it does not.
   */
  readonly dragChannels?: Pick<
    DarwinDragChannels,
    "press" | "move" | "release"
  >;
};

/**
 * The scrub drag vehicle (#603): the compiled `input-drag` helper's
 * segmented press/move/release composed with a per-segment topmost
 * census check against the owned pid — the same foreign-abort rule the
 * drag-drop element drags follow. Absent helpers (or an explicit
 * `dragChannels: null`-equivalent via no helpers) leave `drag` unset so
 * the controller refuses `unsupported` rather than posting anything.
 */
/** The WindowServer census seam both the drag vehicle and the calibration yield check share. */
function macWindowCensus(
  seams: TimelineSeams,
  target: GuiObservationTarget,
): () => ReturnType<typeof windowServerCensus> {
  return (
    seams.census ??
    (() =>
      windowServerCensus(
        seams.censusRun ??
          censusRunnerInSession(
            target.session,
            seams.runSession ?? runInSession,
          ),
      ))
  );
}

/** Topmost-window occupant at a global point, or null — throws when the census cannot answer. */
function macTopmostAt(
  census: () => ReturnType<typeof windowServerCensus>,
): (point: { x: number; y: number }) => { pid: number } | null {
  return (point) => {
    const result = census();
    if (!result.available) {
      throw new Error(`window census unavailable: ${result.reason}`);
    }
    const top = topmostWindowAtPoint(result.windows, point);
    return top === null ? null : { pid: top.pid };
  };
}

function timelineDrag(
  seams: TimelineSeams,
  target: GuiObservationTarget,
): NonNullable<TimelineMouseOps["drag"]> | null {
  const helpersDir = seams.helpersDir ?? ensureDarwinInputHelpers();
  const channels =
    seams.dragChannels ??
    (helpersDir === null
      ? null
      : darwinDragChannels(
          sessionInputExec({
            session: target.session,
            helpersDir,
            // A full scrub is ~12 helper invocations plus session
            // watchdogs; match the drag-drop exec budget.
            timeoutMs: 120_000,
          }),
          { tap: "session" },
        ));
  if (channels === null) {
    return null;
  }
  const topmostAt = macTopmostAt(macWindowCensus(seams, target));
  return darwinSegmentedDrag({
    channels,
    ownedPid: target.pid,
    topmostAt: (point) => topmostAt(point),
  });
}

/**
 * Bind the platform-neutral controller to the macOS GUI recovery and the
 * session's DOM readback. Two `MacGuiRecovery` views share the target:
 * observation (console session allowed, like `ae.dockedPane()`) and
 * mutation (same allow-console posture as `ae.panel()` — the lease,
 * audit and attribution re-checks are unchanged, and the gate refuses
 * before either is reached today).
 */
function macTimelineOps(
  target: GuiObservationTarget,
  session: Session,
  seams: TimelineSeams,
): {
  pane: DockedPaneObserver;
  mouse: TimelineMouseOps;
  readback: TimelineReadback;
  topmostAt: (point: { x: number; y: number }) => { pid: number } | null;
} {
  const {
    authorizeMutation: _gate,
    postcondition: _post,
    sleep: _sleep,
    now: _now,
    newOperationId: _opId,
    ...guiSeams
  } = seams;
  const base: GuiRecoveryOptions = {
    session: target.session,
    pid: target.pid,
    // Same posture as ae.panel(): ops only ever address surfaces the
    // census attributes to this owned pid, inside the GUI lease. The
    // console-session refusal guards blind recovery clicks, not an
    // explicitly requested, pane-scoped input op.
    allowConsoleSession: true,
    ...guiSeams,
  };
  const mutator = new MacGuiRecovery(base);
  const drag = timelineDrag(seams, target);
  return {
    pane: new DockedPaneObserver({
      pid: target.pid,
      ops: macDockedPaneOps(target, { ...guiSeams }),
      ...(seams.bounds === undefined ? {} : { bounds: seams.bounds }),
    }),
    mouse: {
      // clickAt returns false on a provable non-post; the controller
      // maps that to `refused`. `drag` is the compiled `input-drag`
      // helper's segmented vehicle (#422) composed with per-segment
      // topmost census checks — absent helpers leave it unset so scrub
      // reports `unsupported`, never a fake drag.
      click: (x, y) => mutator.clickAt(x, y),
      ...(drag === null ? {} : { drag }),
    },
    readback: {
      comp: (name) =>
        session.call<CompInfo>("comp.info", "comp.info", { name }),
      compTime: (name) =>
        session.call<CompTime>("comp.time", "comp.time", { name }),
      layers: (name) =>
        session.call<LayerInfo[]>("comp.layers", "comp.layers", { name }),
      property: (comp, layer, path) =>
        session.call<PropertyInfo>("layer.property", "layer.property", {
          comp,
          layer,
          path: [...path],
        }),
      // T01 (#660): the calibration target proof needs the comp the GUI
      // timeline is actually bound to — `project.state.activeItem`,
      // the same readback drag-drop uses for its snapshot.
      activeComp: async () => {
        const state = await session.call<ProjectState>(
          "project.state",
          "project.state",
        );
        return state.activeItem;
      },
    },
    // The calibration yield probe shares the drag vehicle's census —
    // a foreign topmost at a probe point skips the act rather than
    // posting input a covering window would eat (#603).
    topmostAt: macTopmostAt(macWindowCensus(seams, target)),
  };
}

/**
 * A resolved timeline pane of the session's owned After Effects. Every
 * op re-resolves the pane and re-verifies attribution — a `Timeline` is
 * a locator, not a handle, matching the panel/docked-pane contract.
 */
export class Timeline {
  readonly #controller: TimelineController;
  readonly #telemetry: OpTelemetry | undefined;

  constructor(controller: TimelineController, telemetry?: OpTelemetry) {
    this.#controller = controller;
    this.#telemetry = telemetry;
  }

  /**
   * Scrub the timeline to `frame` (comp frames) by dragging on the
   * ruler. Mutate-gui + gated; the oracle is `comp.time` within ±1
   * frame. Bounded wait — deadline reports `indeterminate`, never resend.
   */
  scrub(request: ScrubRequest): Promise<ScrubResult> {
    return observeOp(this.#telemetry, "timeline.scrub", { request }, () =>
      this.#controller.scrub(request),
    );
  }

  /**
   * Measure the timeline ruler geometry for `comp` — the supply contract
   * for `ScrubRequest.ruler` (#603). Mutate-gui + gated as
   * `calibrate-ruler`: exploratory probe drags await the A-SAFETY
   * disposition that currently permits `scrub` only, so this reports
   * `refused` until then. On `stale-locator` from a supplied ruler,
   * re-run this op — never reuse the stale rect.
   */
  calibrateRuler(request: CalibrateRulerRequest): Promise<CalibrateRulerResult> {
    return observeOp(this.#telemetry, "timeline.calibrateRuler", { request }, () =>
      this.#controller.calibrateRuler(request),
    );
  }

  /**
   * Click a visible layer/property row. The row locator is text +
   * optional ordinal; `verify` names the DOM readback that must report
   * the selection. Mutate-gui + gated.
   */
  selectRow(request: SelectRowRequest): Promise<SelectRowResult> {
    return observeOp(this.#telemetry, "timeline.selectRow", { request }, () =>
      this.#controller.selectRow(request),
    );
  }

  /**
   * Navigate to a keyframe — diamond click or navigator arrow. Mutate-gui
   * + gated; the oracle is `comp.time` landing on the expected key.
   */
  navigateToKeyframe(request: NavigateKeyframeRequest): Promise<NavigateKeyframeResult> {
    return observeOp(this.#telemetry, "timeline.navigateToKeyframe", { request }, () =>
      this.#controller.navigateToKeyframe(request),
    );
  }

  /**
   * The pane's visible row identities — observe-class, for building
   * `TimelineRowLocator`s. Never mutates.
   */
  rows(): Promise<DockedPaneRow[]> {
    return observeOp(this.#telemetry, "timeline.rows", undefined, () =>
      Promise.resolve().then(() => this.#controller.rows()),
    );
  }
}

/**
 * The `ae.timeline()` body: attest the owned target, refuse unsupported
 * platforms, and bind the controller. Called with the session's
 * `recoveryTarget()` and `Session` — `target === null` means no owned
 * pid/session is provable.
 */
export function timelineForTarget(
  target: GuiObservationTarget | null,
  session: Session,
  locator: DockedPaneLocator,
  seams: TimelineSeams = {},
): Timeline {
  if (target === null) {
    throw new TimelineError(
      "unavailable",
      "no owned After Effects process and GUI session is attested for this session " +
        '(ownership must be "owned" and the transport must name its target); ' +
        "there is no proven pane to resolve a timeline against",
    );
  }
  if (process.platform !== "darwin") {
    throw new TimelineError(
      "unsupported",
      `timeline operations are implemented for macOS only in this slice; ` +
        `platform is ${process.platform}`,
    );
  }
  const ops = macTimelineOps(target, session, seams);
  const options: TimelineControllerOptions = {
    pane: ops.pane,
    paneLocator: locator,
    mouse: ops.mouse,
    readback: ops.readback,
    topmostAt: ops.topmostAt,
    // The A-SAFETY gate is wired explicitly, not left to the controller's
    // fail-closed default: `docs/gui-supervision-safety-gates.md` is the
    // policy source and `src/timeline/gate.ts` its single code flip point.
    authorizeMutation: seams.authorizeMutation ?? timelineMutationGate(),
    ...(seams.postcondition === undefined
      ? {}
      : { postcondition: seams.postcondition }),
    ...(seams.sleep === undefined ? {} : { sleep: seams.sleep }),
    ...(seams.now === undefined ? {} : { now: seams.now }),
    ...(seams.newOperationId === undefined
      ? {}
      : { newOperationId: seams.newOperationId }),
  };
  return new Timeline(new TimelineController(options), session.telemetry);
}
