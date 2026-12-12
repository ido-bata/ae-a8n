/**
 * Ruler-geometry derivation tests (#603). Pure math — the affine
 * contract was established on a real host by
 * `scripts/poc/timeline/calibrate.mjs`; these tests pin the conversion
 * so a refactor cannot silently flip the axis.
 */

import { describe, expect, it } from "vitest";

import {
  compFrameAtX,
  rulerGeometryForRect,
  type TimelineRulerAxis,
} from "../../src/timeline/ruler-geometry.js";

const AXIS: TimelineRulerAxis = { originX: 100, framesPerPx: 0.5 };

describe("compFrameAtX", () => {
  it("inverts the calibrated affine map", () => {
    // PoC identity: x = originX + frame / framesPerPx
    expect(compFrameAtX(AXIS, 100)).toBe(0);
    expect(compFrameAtX(AXIS, 200)).toBe(50);
    expect(compFrameAtX(AXIS, 0)).toBe(-50);
  });

  it("handles a negative framesPerPx without special-casing", () => {
    const reversed: TimelineRulerAxis = { originX: 100, framesPerPx: -0.5 };
    expect(compFrameAtX(reversed, 200)).toBe(-50);
  });
});

describe("rulerGeometryForRect", () => {
  it("reports the comp frames at the visible rect's edges", () => {
    const geometry = rulerGeometryForRect(
      { x: 200, y: 400, width: 300, height: 10 },
      AXIS,
    );
    expect(geometry.frame).toEqual({ x: 200, y: 400, width: 300, height: 10 });
    expect(geometry.startFrame).toBe(50);
    expect(geometry.endFrame).toBe(200);
  });

  it("tracks a scrolled view: moving the rect moves the frame window", () => {
    const scrolled = rulerGeometryForRect(
      { x: 400, y: 400, width: 300, height: 10 },
      AXIS,
    );
    expect(scrolled.startFrame).toBe(150);
    expect(scrolled.endFrame).toBe(300);
  });

  it("rejects a zero framesPerPx — the frame→x map is undefined", () => {
    expect(() =>
      rulerGeometryForRect(
        { x: 0, y: 0, width: 10, height: 10 },
        { originX: 0, framesPerPx: 0 },
      ),
    ).toThrow(TypeError);
  });

  it("rejects non-positive or non-finite rects", () => {
    expect(() =>
      rulerGeometryForRect(
        { x: 0, y: 0, width: 0, height: 10 },
        AXIS,
      ),
    ).toThrow(TypeError);
    expect(() =>
      rulerGeometryForRect(
        { x: Number.NaN, y: 0, width: 10, height: 10 },
        AXIS,
      ),
    ).toThrow(TypeError);
  });
});
