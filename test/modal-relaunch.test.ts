/**
 * The launch-side modal relaunch decision (#510): which `modal-blocked`
 * readiness failures may recycle the spawned host and try once more, and
 * which stand as the typed failure. The terminate → relaunch orchestration
 * itself rides on `terminateSessionHost`'s own proven gates; what this
 * pins is the eligibility boundary — persistent human-decision classes
 * never relaunch, everything else (including unclassified) does.
 */

import { describe, expect, it } from "vitest";

import { modalBlockRelaunchEligible } from "../src/api/launch.js";
import type { ReadinessFailure } from "../src/driver/driver.js";

function readiness(overrides: Partial<ReadinessFailure> = {}): ReadinessFailure {
  return {
    phase: "scriptable-wait",
    reason: "modal-blocked",
    code: "modal-blocked:test",
    detail: "a blocking window was observed",
    ...overrides,
  };
}

function modal(dialogClass: string | null) {
  return {
    dialogClass,
    tier: "human-required",
    code: null,
    title: "dialog",
    host: "modal-blocked",
  };
}

describe("modalBlockRelaunchEligible (#510)", () => {
  it("refuses every non-modal readiness reason", () => {
    expect(modalBlockRelaunchEligible(undefined)).toBe(false);
    for (const reason of ["still-launching", "probe-failure", "timeout"] as const) {
      expect(modalBlockRelaunchEligible(readiness({ reason }))).toBe(false);
    }
  });

  it("allows a relaunch for a transient dialog class", () => {
    expect(
      modalBlockRelaunchEligible(
        readiness({ code: "modal-blocked:after-effects-crash-repair", modal: modal("after-effects-crash-repair") }),
      ),
    ).toBe(true);
  });

  it("allows a relaunch for an unclassified blocking window", () => {
    expect(
      modalBlockRelaunchEligible(
        readiness({ code: "modal-blocked:unclassified", modal: modal(null) }),
      ),
    ).toBe(true);
    expect(modalBlockRelaunchEligible(readiness())).toBe(true);
  });

  it("refuses classes a restart cannot clear", () => {
    for (const dialogClass of [
      "adobe-sign-in",
      "adobe-licence",
      "after-effects-unsaved-changes",
      "script-file-network-permission",
    ]) {
      expect(
        modalBlockRelaunchEligible(
          readiness({ code: `modal-blocked:${dialogClass}`, modal: modal(dialogClass) }),
        ),
      ).toBe(false);
    }
  });
});
