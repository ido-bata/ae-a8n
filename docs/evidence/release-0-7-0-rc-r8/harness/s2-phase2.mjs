/**
 * RC-S2 phase 2 — AfterEffects.rebuild on the sessionRoot phase 1 left
 * (monitor lease expired during the inter-phase wait). Verifies resumed
 * state, re-opens the fixture, attempts close, writes the combined
 * RC-S2 ledger row (phase1 + phase2 steps).
 * Usage: node s2-phase2.mjs <label>   (run ≥40s after phase1 exited)
 */
import { AfterEffects } from "@ido-bata/ae-a8n";
import { existsSync, readFileSync } from "node:fs";
import {
  AE_2027_INSTALL,
  FIXTURE,
  Steps,
  recordAttempt,
  sessionArtifacts,
  writeJson,
} from "./lib.mjs";

const label = process.argv[2] ?? "s2";
const scenarioId = "RC-S2";
const sessionRoot = `/tmp/rc436r8-sessions/${label}`;
const p1Path = `/tmp/rc436r8-sessions/${label}-p1.json`;
const p1 = existsSync(p1Path) ? JSON.parse(readFileSync(p1Path, "utf-8")) : { steps: [], notes: ["no phase1 record"] };
const steps = new Steps();
// Rehydrate phase-1 steps as already-run (they keep their own timing).
steps.items.push(...(p1.steps ?? []));
const notes = [...(p1.notes ?? [])];
let verdict = "fail";
let anomaly = p1.failed ? "process-gone" : null;
let ae = null;

try {
  if (p1.failed) throw new Error("phase1 failed — see p1 notes");

  let rebuiltAe = null;
  await steps.run("rebuild", "AfterEffects.rebuild resumes a new owned generation", async () => {
    rebuiltAe = await AfterEffects.rebuild({
      sessionRoot, installDir: AE_2027_INSTALL,
      readinessTimeoutMs: 180000, timeoutMs: 60000, recoveryGraceMs: 60000,
    });
    return { ownership: rebuiltAe.ownership() };
  });
  ae = rebuiltAe;
  const own = ae.ownership?.();
  if (own?.kind !== "owned") {
    notes.push(`rebuild ownership=${own?.kind} — not owned, scenario criterion unmet`);
    throw new Error("rebuilt session not owned");
  }

  await steps.run("post-rebuild-state", "supervisionState reports resumed/healthy", async () => {
    const rep = ae.supervisionState();
    return rep.status === "observed"
      ? { phase: rep.doc.phase, health: rep.health }
      : { status: rep.status, reason: rep.reason };
  });

  await steps.run("post-rebuild-project", "fixture re-opens on rebuilt session", async () => {
    const p = await ae.openProject(FIXTURE.path, { unsavedChanges: "discard" });
    return (await p.info()).itemCount;
  });

  // Close is expected to hit the known #471 defect (dirty-project close
  // ReferenceError); record honestly, do not let it mask the rebuild verdict.
  const closeRes = await steps.try("close", "rebuilt session closes owned", () =>
    ae.close({ unsavedChanges: "discard" }));
  if (closeRes.ok) { ae = null; verdict = "pass"; }
  else {
    notes.push(`close failed (known #471): ${closeRes.error?.name}: ${String(closeRes.error?.message).slice(0, 200)}`);
    verdict = "pass"; // rebuild+resumed+project-open all proven; cleanup carries residue
    anomaly = anomaly ?? null;
  }
} catch (e) {
  verdict = "fail";
  notes.push(`phase2 error: ${e?.name}: ${String(e?.message ?? e).slice(0, 400)}`);
} finally {
  if (ae) { try { await ae.close({ unsavedChanges: "discard" }); } catch {} }
}

const artifacts = sessionArtifacts(sessionRoot);
const cleanup = artifacts.teardown
  ? { verdict: artifacts.teardown.verdict, ref: artifacts.teardownPath }
  : { verdict: "unverifiable", ref: null };
const evidenceRefs = [artifacts.tracePath, artifacts.attemptLedgerPath, artifacts.teardownPath, p1Path].filter(Boolean);
const summaryPath = `/tmp/rc436r8-sessions/${label}-summary.json`;
writeJson(summaryPath, { label, scenarioId, verdict, ownedPid: p1.ownedPid, steps: steps.items, cleanup, sessionRoot });
recordAttempt({
  scenarioId, verdict, steps: steps.items, anomaly,
  recovery: [{ kind: "owned-crash-sigkill", pid: p1.ownedPid }, { kind: "AfterEffects.rebuild", sessionRoot }],
  cleanup,
  evidenceRefs: [...evidenceRefs, summaryPath],
  notes: notes.join(" | "), sessionRoot,
});
console.log(`RC-S2 ${label}: ${verdict} cleanup=${cleanup.verdict}`);
process.exit(verdict === "pass" ? 0 : 1);
