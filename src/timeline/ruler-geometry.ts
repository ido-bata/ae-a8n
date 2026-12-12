/**
 * Timeline ruler geometry derivation (#603,
 * `specs/resilient-operation-control/spec.md` §3.4).
 *
 * `TimelineRulerGeometry` is caller-supplied to every coordinate-bearing
 * timeline op, but nothing in the product produced it: the PoC's
 * comp.time-guided calibration (`scripts/poc/timeline/calibrate.mjs`)
 * established that AE's ruler is an affine map — comp frame `f` renders
 * at screen x `originX + f / framesPerPx` — and that a single click
 * probe plus slope drags pins both parameters down. This module is the
 * pure conversion half of that contract:
 *
 *   - `TimelineRulerAxis` is the calibrated affine (originX, framesPerPx);
 *   - `compFrameAtX` inverts the map for any screen x;
 *   - `rulerGeometryForRect` turns a measured visible-ruler rect (from
 *     the workspace-XML dock leaf projected onto the client area, with
 *     the ruler strip y measured inside it) into the geometry the
 *     controller re-verifies against the pane frame on every op.
 *
 * The axis is view-state, not layout: horizontal scroll or zoom moves
 * `originX`/`framesPerPx`, so a stale axis produces geometry that fails
 * the controller's `frameContains` check or misses its postcondition —
 * the recalibration rule is "re-run the calibration op", never reuse.
 *
 * Verification level: `automated test` — pure math, no AE required.
 */

import type { PanelFrame } from "../panels/types.js";
import type { TimelineRulerGeometry } from "./types.js";

/**
 * The calibrated time axis. `x = originX + frame / framesPerPx` maps a
 * comp frame to a global screen x; `framesPerPx` is signed so a
 * reversed axis stays representable (the math does not care, and AE's
 * real orientation is a real-host question).
 */
export type TimelineRulerAxis = {
  /** Global x where comp frame 0 renders. */
  readonly originX: number;
  /** Signed comp frames per screen point. */
  readonly framesPerPx: number;
};

/** Comp-frame value rendered at global screen x. */
export function compFrameAtX(axis: TimelineRulerAxis, x: number): number {
  return (x - axis.originX) * axis.framesPerPx;
}

function requireFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
}

/**
 * Derives `TimelineRulerGeometry` for a measured ruler-strip rect: the
 * frame values shown at the rect's left and right edges. The rect is
 * the *visible viewport* — whatever portion of the comp axis the pane
 * currently shows — so `startFrame`/`endFrame` track scroll and zoom
 * instead of assuming the whole comp fits.
 */
export function rulerGeometryForRect(
  rect: PanelFrame,
  axis: TimelineRulerAxis,
): TimelineRulerGeometry {
  requireFinite("rect.x", rect.x);
  requireFinite("rect.y", rect.y);
  requireFinite("rect.width", rect.width);
  requireFinite("rect.height", rect.height);
  requireFinite("axis.originX", axis.originX);
  requireFinite("axis.framesPerPx", axis.framesPerPx);
  if (rect.width <= 0 || rect.height <= 0) {
    throw new TypeError("ruler rect must have positive width and height");
  }
  if (axis.framesPerPx === 0) {
    throw new TypeError("axis.framesPerPx must be non-zero");
  }
  return {
    frame: rect,
    startFrame: compFrameAtX(axis, rect.x),
    endFrame: compFrameAtX(axis, rect.x + rect.width),
  };
}
