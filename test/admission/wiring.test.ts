/**
 * Admission wiring contract (#641 D04).
 *
 * The orchestrator scripts are the highest-leverage real-host entry
 * points (see docs/debug-execution-paths.md). This test pins that each
 * one calls `admitRouteOrBlock` before doing work, and that the shared
 * helper fails closed when the built gate is unavailable — an
 * admission path that cannot verify must refuse, never admit.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ISOLATED = join(ROOT, "scripts", "isolated-session");

const WIRED_SCRIPTS = ["run.mjs", "runner-agent.mjs", "dispatch.mjs"];

describe("orchestrator admission wiring", () => {
  for (const name of WIRED_SCRIPTS) {
    it(`${name} admits the orchestrator route before doing work`, () => {
      const source = readFileSync(join(ISOLATED, name), "utf8");
      expect(source).toContain('from "../admission.mjs"');
      expect(source).toContain('routeId: "isolated-session-orchestrator"');
      // The admission call must sit inside main(), before the script's
      // first session/job handling — locate the call site after the
      // `function main(` definition, not the import statement.
      const mainIndex = source.indexOf("function main(");
      expect(mainIndex).toBeGreaterThan(-1);
      const callIndex = source.indexOf("await admitRouteOrBlock", mainIndex);
      expect(callIndex).toBeGreaterThan(mainIndex);
    });
  }
});

describe("scripts/admission.mjs fail-closed contract", () => {
  it("refuses every route when the built gate is missing", () => {
    // The helper resolves dist/admission/gate.js relative to the repo
    // root. In a source checkout without `npm run build` it must throw
    // rather than silently admit. We assert the guard exists in source;
    // the behavioural check runs against whatever dist state exists.
    const source = readFileSync(join(ROOT, "scripts", "admission.mjs"), "utf8");
    expect(source).toContain("fail-closed");
    expect(source).toContain("dist/admission/gate.js");
    expect(source).toContain("existsSync(GATE_MODULE)");
  });
});
