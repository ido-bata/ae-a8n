import { describe, expect, it } from "vitest";
import {
  diffSnapshots,
  judgeExpectedAddition,
  nameAmbiguity,
  type OracleItem,
  type OracleSnapshot,
} from "../../scripts/realhost-oracle/judge.mjs";

const comp = (name: string, over: Partial<OracleItem> = {}): OracleItem => ({
  i: 1,
  n: name,
  t: "Composition",
  w: 64,
  h: 64,
  d: 1,
  fps: 30,
  ...over,
});

const snap = (items: OracleItem[]): OracleSnapshot => ({
  capturedAtMs: 0,
  receivedAtMs: 0,
  numItems: items.length,
  file: "",
  items,
});

const EXPECTED = {
  name: "u4x-a",
  typeName: "Composition",
  width: 64,
  height: 64,
  duration: 1,
  frameRate: 30,
};

describe("diffSnapshots", () => {
  it("reports added and removed by type+name key", () => {
    const before = snap([comp("a"), { i: 2, n: "solid", t: "Footage" }]);
    const after = snap([comp("a"), comp("b")]);
    const { added, removed } = diffSnapshots(before, after);
    expect(added.map((i) => i.n)).toEqual(["b"]);
    expect(removed.map((i) => i.n)).toEqual(["solid"]);
  });
});

describe("nameAmbiguity", () => {
  it("is 0 when absent or unique, count when duplicated", () => {
    expect(nameAmbiguity(snap([]), "x")).toBe(0);
    expect(nameAmbiguity(snap([comp("x")]), "x")).toBe(0);
    expect(nameAmbiguity(snap([comp("x"), comp("x", { i: 2 })]), "x")).toBe(2);
  });
});

describe("judgeExpectedAddition", () => {
  it("accepts exactly one matching addition and nothing else", () => {
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([comp("u4x-a")]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("ok");
    expect(verdict.reasons).toEqual([]);
  });

  it("refuses when the expected item is missing (response lost, effect absent)", () => {
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("was not added");
  });

  it("refuses duplicates of the expected name", () => {
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([comp("u4x-a"), comp("u4x-a", { i: 2 })]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toMatch(/added 2 times|ambiguous/);
  });

  it("refuses a stale generation: name present in a prior snapshot", () => {
    const prior = snap([comp("u4x-a")]);
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([comp("u4x-a")]),
      priorSnapshots: [prior],
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("stale generation");
  });

  it("refuses same-name different target already in before-state", () => {
    const verdict = judgeExpectedAddition({
      before: snap([comp("u4x-a", { t: "Footage" })]),
      after: snap([comp("u4x-a", { t: "Footage" }), comp("u4x-a", { i: 2 })]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("already present");
  });

  it("refuses attribute mismatch on the added item", () => {
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([comp("u4x-a", { w: 320 })]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("w=320");
  });

  it("refuses when a pinned attribute was not recorded (missing evidence)", () => {
    const noFps = comp("u4x-a");
    delete noFps.fps;
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([noFps]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("fps=undefined");
  });

  it("refuses a diff across different project files (別project)", () => {
    const before = { ...snap([]), file: "/p/a.aep" };
    const after = { ...snap([comp("u4x-a")]), file: "/p/b.aep" };
    const verdict = judgeExpectedAddition({ before, after, expected: EXPECTED });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("project file identity changed");
  });

  it("refuses a non-monotonic after snapshot (旧世代観測)", () => {
    const before = { ...snap([]), capturedAtMs: 2000 };
    const after = { ...snap([comp("u4x-a")]), capturedAtMs: 1000 };
    const verdict = judgeExpectedAddition({ before, after, expected: EXPECTED });
    expect(verdict.verdict).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("not newer");
  });

  it("treats empty project file on both sides as vacuous, not as identity", () => {
    // An unsaved project reports file:"" — equality carries no
    // cross-project evidence. The judge must not refuse on that alone
    // (the U4 scenario runs unsaved), and the disclosure lives in the
    // report's observationLimits; a real path on either side still
    // binds.
    const verdict = judgeExpectedAddition({
      before: snap([]),
      after: snap([comp("u4x-a")]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("ok");
    // But an empty -> saved transition IS an identity change.
    const saved = judgeExpectedAddition({
      before: snap([]),
      after: { ...snap([comp("u4x-a")]), file: "/p/a.aep" },
      expected: EXPECTED,
    });
    expect(saved.verdict).toBe("refused");
    expect(saved.reasons.join(" ")).toContain("project file identity changed");
  });

  it("refuses unexpected additions and removals", () => {
    const verdict = judgeExpectedAddition({
      before: snap([comp("keep")]),
      after: snap([comp("u4x-a"), comp("surprise")]),
      expected: EXPECTED,
    });
    expect(verdict.verdict).toBe("refused");
    const text = verdict.reasons.join(" ");
    expect(text).toContain("unexpected addition");
    expect(text).toContain("unexpected removal");
  });
});
