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
      matchedResultEnvelopeIds: ["req-1"],
      matchedResultExecCounts: [1],
      matchedResultLandedAfterDeadlineMs: [15962],
      execCounterVerified: true,
      sendSide: {
        requestFileCount: 1,
        entryScriptCount: 1,
        traceRowCount: 1,
        traceEpoch: "sess-1",
        requestEnvelopeId: "req-1",
        requestMethod: "u4.slowComp",
        requestSessionId: "sess-1",
        requestParamName: "run-b",
      },
      pending: [{ requestId: "req-1", status: "timed-out" }],
      sessionStillUsable: true,
    },
    "C.close-a": {
      closeOutcome: "closed",
      closeResult: { quit: true, ownership: "owned", reason: null },
      hostGoneAfterClose: true,
    },
    "C.launch": { ownership: "owned" },
    "C.oracle.readback": { judge: "ok", reasons: [], nameCount: 1 },
    "C.close-c": {
      closeOutcome: "closed",
      closeResult: { quit: true, ownership: "owned", reason: null },
      hostGoneAfterClose: true,
    },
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
    // run8 predates the #695 close-evidence fields: its "closed" claims
    // are re-judged as evidence-insufficient, not silently accepted.
    expect(result.failures.join("\n")).toContain("evidence insufficient");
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

  // #682 re-audit: a "closed" claim is cross-checked against the close
  // evidence recorded beside it — reading closeOutcome alone lets a
  // forged or mutated record pass.
  it("refuses a closed claim contradicted by closeResult.quit=false", () => {
    const legs = passingLegs();
    legs["C.close-a"]!["closeResult"] = { quit: false, ownership: "owned", reason: null };
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("contradicts recorded close evidence");
    expect(result.failures.join("\n")).toContain("closeResult.quit=false");
  });

  it("refuses a closed claim contradicted by hostGoneAfterClose=false", () => {
    const legs = passingLegs();
    legs["C.close-c"]!["hostGoneAfterClose"] = false;
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("hostGoneAfterClose=false");
  });

  it("refuses a closed claim carrying closeError or quitLoss", () => {
    for (const [field, value] of [
      ["closeError", { name: "Error", message: "quit ack lost" }],
      ["quitLoss", { requestId: "q", delivery: "unknown", target: "gone" }],
    ] as const) {
      const legs = passingLegs();
      legs["C.close-a"]![field] = value;
      const result = evaluateU4Legs(legs);
      expect(result.verdict, field).toBe("fail");
      expect(result.failures.join("\n")).toContain("contradicts recorded close evidence");
    }
  });

  it("refuses a closed claim with no close evidence fields (pre-#695 format)", () => {
    const legs = passingLegs();
    legs["C.close-a"] = { closeOutcome: "closed" };
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("evidence insufficient");
  });

  // #682 re-audit: matchedResultFiles === 1 cannot exclude a same-id
  // redelivery — send-side attempt count, id joins and the host-side
  // execution count must all be proven.
  it("fails when the host-side execution count is not proven exactly 1", () => {
    for (const execCounts of [[2], [null], []] as const) {
      const legs = passingLegs();
      legs["B.oracle.exactlyOnce"]!["matchedResultExecCounts"] = [...execCounts];
      const result = evaluateU4Legs(legs);
      expect(result.verdict, JSON.stringify(execCounts)).toBe("fail");
      expect(result.failures.join("\n")).toContain("execution count is not proven exactly 1");
    }
  });

  it("fails when the $.global counter persistence was not verified", () => {
    const legs = passingLegs();
    legs["B.oracle.exactlyOnce"]!["execCounterVerified"] = false;
    const result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("execution counter unverified");
  });

  it("fails when send-side dispatch evidence is missing or ambiguous", () => {
    const legs = passingLegs();
    delete legs["B.oracle.exactlyOnce"]!["sendSide"];
    let result = evaluateU4Legs(legs);
    expect(result.verdict).toBe("fail");
    expect(result.failures.join("\n")).toContain("send-side dispatch evidence missing");

    for (const [field, value] of [
      ["requestFileCount", 0],
      ["requestFileCount", 2],
      ["entryScriptCount", 0],
      ["traceRowCount", 2],
    ] as const) {
      const mutated = passingLegs();
      (mutated["B.oracle.exactlyOnce"]!["sendSide"] as Record<string, unknown>)[field] = value;
      result = evaluateU4Legs(mutated);
      expect(result.verdict, `${field}=${value}`).toBe("fail");
      expect(result.failures.join("\n")).toContain(`send-side ${field}=`);
    }
  });

  it("fails when the request/result id joins or generation correlation break", () => {
    for (const [mutate, expected] of [
      [
        (once: Record<string, unknown>) => {
          (once["sendSide"] as Record<string, unknown>)["requestEnvelopeId"] = "other-id";
        },
        "request envelope id does not join",
      ],
      [
        (once: Record<string, unknown>) => {
          (once["sendSide"] as Record<string, unknown>)["traceEpoch"] = "other-session";
        },
        "trace epoch does not match",
      ],
      [
        (once: Record<string, unknown>) => {
          (once["sendSide"] as Record<string, unknown>)["requestSessionId"] = null;
        },
        "no session marker",
      ],
      [
        (once: Record<string, unknown>) => {
          once["matchedResultEnvelopeIds"] = ["other-id"];
        },
        "result envelope id missing or not joined",
      ],
      [
        (once: Record<string, unknown>) => {
          once["matchedResultFiles"] = ["other.result.json"];
        },
        "not the timed-out request's own result path",
      ],
    ] as const) {
      const legs = passingLegs();
      mutate(legs["B.oracle.exactlyOnce"] as Record<string, unknown>);
      const result = evaluateU4Legs(legs);
      expect(result.verdict, expected).toBe("fail");
      expect(result.failures.join("\n")).toContain(expected);
    }
  });
});
