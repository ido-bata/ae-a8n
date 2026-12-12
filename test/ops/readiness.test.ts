/**
 * Per-path readiness profiles and stage vocabulary (#508): the PoC-D
 * measurements are declared per path, GUI observation is never a launch
 * gate, and unmapped transports resolve to null — never a guessed path.
 */

import { describe, expect, it } from "vitest";

import {
  READINESS_STAGES,
  TRANSPORT_PATH_PROFILES,
  stageBudgetMs,
  transportPathProfile,
} from "../../src/operations/readiness.js";

describe("readiness stages (#508)", () => {
  it("declares the five decomposed stages in contract order", () => {
    expect(READINESS_STAGES).toEqual([
      "process-identity",
      "gui-observation",
      "bootstrap-injection",
      "transport-handshake",
      "workload-prerequisite",
    ]);
  });
});

describe("transport path profiles (#508)", () => {
  it("carries the PoC-D real-host measurements", () => {
    const si = transportPathProfile("script-invocation");
    const disp = transportPathProfile("in-ae-dispatcher");
    expect(si?.measuredRttP50Ms).toBe(184);
    expect(si?.blockResistant).toBe(false);
    expect(si?.role).toBe("default");
    expect(disp?.measuredRttP50Ms).toBe(313);
    expect(disp?.blockResistant).toBe(true);
    expect(disp?.role).toBe("block-resistant");
  });

  it("keeps native-channel honest: declared, unmeasured", () => {
    const native = transportPathProfile("native-channel");
    expect(native?.measuredRttP50Ms).toBeNull();
    expect(native?.stageBudgetsMs).toEqual({});
  });

  it("maps only declared transport kinds; unknown kinds get no profile", () => {
    expect(transportPathProfile("fake-in-process")).toBeNull();
    expect(transportPathProfile("bogus")).toBeNull();
    expect(TRANSPORT_PATH_PROFILES.map((p) => p.path)).toEqual([
      "script-invocation",
      "in-ae-dispatcher",
      "native-channel",
    ]);
  });

  it("resolves per-stage budgets without inventing defaults", () => {
    const si = transportPathProfile("script-invocation");
    expect(stageBudgetMs(si, "bootstrap-injection")).toBe(60_000);
    expect(stageBudgetMs(si, "gui-observation")).toBeNull();
    expect(stageBudgetMs(null, "transport-handshake")).toBeNull();
  });
});
