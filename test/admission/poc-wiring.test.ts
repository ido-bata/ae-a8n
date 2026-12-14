/**
 * Real-host entry deny proof (#636 D02/D04).
 *
 * Every script that can reach a real After Effects — the `scripts/poc/**`
 * probes, `scripts/probe/startup.mjs` and `scripts/inprocess/proof.mjs` —
 * must call `admitRouteOrBlock` before any launch or input work.
 * `scripts/inprocess/proof.mjs` is deliberately NOT wired: it only
 * prepares/pings a private file channel — the AE side is activated
 * manually inside AE, so the script itself launches and injects
 * nothing. The unqualified `inprocess-proof` route record stays as
 * the honest marker until that reach is proven otherwise. The
 * route records for these entries are `unqualified`, so admission must
 * refuse: the script exits non-zero before touching a host. This test
 * spawns representative entries and asserts the refusal is behavioral,
 * not a string match — no GUI input is ever injected (the refusal
 * happens before the first real-host call).
 */

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** One representative per poc family plus the non-poc real-host entries. */
const DENIED_ENTRIES = [
  "scripts/poc/timeline/scrub.mjs",
  "scripts/poc/timeline/calibrate.mjs",
  "scripts/poc/drag/drop.mjs",
  "scripts/poc/drag/element-427.mjs",
  "scripts/poc/menu/invoke.mjs",
  "scripts/poc/panel/mutation.mjs",
  "scripts/poc/ops/windowops.mjs",
  "scripts/poc/dialog/readings.mjs",
  "scripts/poc/workspace/switch.mjs",
  "scripts/poc/session/gui-attach.mjs",
  "scripts/poc/input/focus-yield.mjs",
  "scripts/poc/evidence/stills.mjs",
  "scripts/probe/startup.mjs",
  // Isolated-session payloads are orchestrator-reached but directly
  // invocable: ae-check launches real AE, grant-check raises real TCC
  // dialogs. Each holds its own unqualified route record (#636).
  "scripts/isolated-session/ae-check.mjs",
  "scripts/isolated-session/grant-check.mjs",
] as const;

function run(script: string): { status: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [join(ROOT, script)], {
      cwd: ROOT,
      encoding: "utf-8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, output: stdout };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? -1,
      output: `${e.stdout ?? ""}\n${e.stderr ?? ""}`,
    };
  }
}

describe("real-host entry admission deny (#636 D02)", () => {
  for (const script of DENIED_ENTRIES) {
    it(`${script} refuses before any real-host work`, () => {
      const { status, output } = run(script);
      expect(status, `expected non-zero exit; output:\n${output}`).not.toBe(0);
      expect(
        /admission|refus|unqualified|gate unavailable|blocked/i.test(output),
        `expected an admission refusal, got:\n${output}`,
      ).toBe(true);
    });
  }
});

describe("orchestrator admission deny is behavioral, not a string match (#636)", () => {
  // wiring.test.ts pins that the admitRouteOrBlock call exists and sits
  // inside main(); this proves the refusal actually fires — the route
  // is unqualified, so each orchestrator must exit non-zero with an
  // admission error before touching a session or job.
  for (const script of [
    "scripts/isolated-session/run.mjs",
    "scripts/isolated-session/runner-agent.mjs",
    "scripts/isolated-session/dispatch.mjs",
  ]) {
    it(`${script} exits non-zero on the unqualified route`, () => {
      const { status, output } = run(script);
      expect(status, `expected non-zero exit; output:\n${output}`).not.toBe(0);
      expect(
        /unqualified|RouteAdmissionError|refused/i.test(output),
        `expected an admission refusal, got:\n${output}`,
      ).toBe(true);
    });
  }
});
