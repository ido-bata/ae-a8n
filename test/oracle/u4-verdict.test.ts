/**
 * Whole-run verdict replay (#682 re-audit): `evaluateU4Legs` is the same
 * pure function a live `u4-comp` run and a saved `u4-report.json` both
 * go through, so the judgment can be replayed on stored evidence and
 * exercised against negative cases without a host.
 *
 * The run8 fixture is the real measurement that exposed #687: a 3000 ms
 * budget returning at 20483 ms. Under the receipt-deadline rule it must
 * judge `fail` — the pre-fix evidence is the counterexample, not a pass.
 * The receipt rule is strict (#682 re-audit 2): the requested budget is
 * fixed at `U4_REQUESTED_BUDGET_MS` with no slack — 3000 ms passes, any
 * overage fails, and missing/non-finite/negative times or a tampered
 * `budgetMs` are refused.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  evaluateU4Legs,
  U4_REQUESTED_BUDGET_MS,
} from "../../scripts/realhost-oracle/judge.mjs";

const RUN8_LEGS = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./u4-run8_legs.json", import.meta.url)),
    "utf8",
  ),
) as Record<string, Record<string, unknown>>;

/** A fully passing legs record, built from the run8 shape with honest values. */
function passingLegs(): Record<string, Record<string, unknown>> {
  const legs: Record<string, Record<string, unknown>> = {
    "A.launch": { ownership: "owned" },
    "A.oracle.readback": { judge: "ok", reasons: [], nameCount: 1 },
    "B.timeout.return": {
      returnedMs: U4_REQUESTED_BUDGET_MS,
      budgetMs: U4_REQUESTED_BUDGET_MS,
      slowMs: 20000,
      errorName: "AfterEffectsError",
      causeName: "TimeoutError",
      result: null,
    },
    "B.oracle.exactlyOnce": {
      judge: "ok",
      reasons: [],
      nameCount: 1,
      timedOutRequestId: "req-1",
      matchedResultFiles: ["req-1.result.json"],
      matchedResultLandedAfterDeadlineMs: [15962],
      pending: [{ requestId: "req-1", status: "timed-out" }],
      sessionStillUsable: true,
    },
    "C.close-a": { closeOutcome: "closed" },
    "C.launch": { ownership: "owned" },
    "C.oracle.readback": { judge: "ok", reasons: [], nameCount: 1 },
    "C.close-c": { closeOutcome: "closed" },
  };
  return legs;
}

describe("evaluateU4Legs", () => {
  it("passes a complete honest run", () => {
    const result = evaluateU4Legs(passingLegs());
    expect(result.failures).toEqual([]);
    expect(result.verdict).toBe("pass");
  });

  it("replays the saved run8 evidence as a fail (the #687 counterexample)", () => {
    const result = evaluateU4Legs(RUN8_LEGS);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("receipt deadline exceeded");
    expect(result.failures.join("\n")).toContain("returnedMs=20483");
  });

  it("accepts a receipt exactly at the budget boundary and refuses 1ms over", () => {
    const atBoundary = evaluateU4Legs(passingLegs());
    expect(atBoundary.verdict).toBe("pass");

    const legs = passingLegs();
    legs["B.timeout.return"]!["returnedMs"] = U4_REQUESTED_BUDGET_MS + 1;
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("receipt deadline exceeded");
    expect(result.failures.join("\n")).toContain(
      `returnedMs=${U4_REQUESTED_BUDGET_MS + 1}`,
    );
  });

  it("refuses a tampered, missing, non-finite or negative budget/time", () => {
    for (const [field, value] of [
      ["budgetMs", U4_REQUESTED_BUDGET_MS + 1],
      ["budgetMs", Number.NaN],
      ["budgetMs", -1],
      ["returnedMs", Number.POSITIVE_INFINITY],
      ["returnedMs", -5],
      ["returnedMs", undefined],
    ] as const) {
      const legs = passingLegs();
      if (value === undefined) {
        delete legs["B.timeout.return"]![field];
      } else {
        legs["B.timeout.return"]![field] = value;
      }
      const result = evaluateU4Legs(legs);
      expect(result.verdict, `${field}=${String(value)}`).toBe("fail");
    }
  });

  it("fails on a non-timeout error type", () => {
    const legs = passingLegs();
    legs["B.timeout.return"]!["causeName"] = "AfterEffectsError";
    legs["B.timeout.return"]!["errorName"] = "Error";
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("not a TimeoutError");
  });

  it("fails when the timed-out request is no longer pending-unresolved", () => {
    const legs = passingLegs();
    legs["B.oracle.exactlyOnce"]!["pending"] = [
      { requestId: "req-1", status: "settled" },
    ];
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("not unresolved");
  });

  it("fails when the session is not usable after the timeout", () => {
    const legs = passingLegs();
    legs["B.oracle.exactlyOnce"]!["sessionStillUsable"] = false;
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("did not remain usable");
  });

  it("fails when the late result count is not exactly one", () => {
    const legs = passingLegs();
    legs["B.oracle.exactlyOnce"]!["matchedResultFiles"] = [];
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("expected exactly 1");
  });

  it("fails when the late result did not land after the deadline", () => {
    const legs = passingLegs();
    legs["B.oracle.exactlyOnce"]!["matchedResultLandedAfterDeadlineMs"] = [0];
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("strictly after the budget deadline");
  });

  it("fails and issues zero C legs when close-a is unverified", () => {
    const legs = passingLegs();
    legs["C.close-a"] = { closeOutcome: "unverified", quitLoss: { requestId: "q", delivery: "unknown", target: "gone" } };
    delete legs["C.launch"];
    delete legs["C.oracle.readback"];
    delete legs["C.close-c"];
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("zero C issuance");
  });

  it("fails when the final close is unknown", () => {
    const legs = passingLegs();
    legs["C.close-c"] = { closeOutcome: "unverified" };
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("unknown final close");
  });

  it("fails a legs-only pass when a residual host process remains", () => {
    const result = evaluateU4Legs(passingLegs(), { residualHostProcess: true });
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("residual");
  });

  it("fails a legs-only pass when the run recorded an error", () => {
    const result = evaluateU4Legs(passingLegs(), {
      error: { name: "Error", message: "census could not run" },
    });
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("run recorded an error");
  });
});
