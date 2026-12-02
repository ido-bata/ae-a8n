/**
 * RC-S2 phase 1 — owned AE crash mid-session → process-gone observed.
 * Launches owned AE 2027, opens fixture, SIGKILLs ONLY the path-verified
 * owned pid, waits for supervision `blocked`/process-gone, writes partial
 * steps to <label>-p1.json and EXITS — the monitor lease must expire
 * before a new process may call AfterEffects.rebuild (public contract:
 * rebuild refuses while a live monitor observes the dead pid).
 * No ledger row here; s2-phase2.mjs writes the combined RC-S2 attempt.
 */
import { AfterEffects, waitForSupervisionPhase } from "@ido-bata/ae-a8n";
import { execFileSync } from "node:child_process";
import {
  AE_2027_INSTALL,
  FIXTURE,
  Steps,
  writeJson,
} from "./lib.mjs";

const label = process.argv[2] ?? "s2";
const sessionRoot = `/tmp/rc436r6-sessions/${label}`;
const steps = new Steps();
const notes = [];
let ownedPid = null;
let ae = null;

function pidPath(pid) {
  try {
    return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf-8" }).trim();
  } catch { return null; }
}

try {
  ae = await steps.run("launch", "owned launch of AE 2027", () =>
    AfterEffects.launch({
      sessionRoot, installDir: AE_2027_INSTALL,
      readinessTimeoutMs: 180000, timeoutMs: 60000, recoveryGraceMs: 60000,
    }));

  await steps.run("openProject", "fixture opens", async () => {
    const p = await ae.openProject(FIXTURE.path, { unsavedChanges: "discard" });
    return (await p.info()).itemCount;
  });

  const target = await steps.run("recoveryTarget", "owned pid+session attested", () => ae.recoveryTarget());
  ownedPid = target?.pid ?? null;
  if (!ownedPid) throw new Error("no recovery target — cannot prove owned pid");
  const exe = pidPath(ownedPid);
  if (!exe || !exe.includes("After Effects 2027")) {
    throw new Error(`pid ${ownedPid} path is not AE 2027: ${exe} — refusing to signal`);
  }

  await steps.run("crash-sigkill", `SIGKILL owned pid ${ownedPid} (path verified: ${exe})`, () => {
    process.kill(ownedPid, "SIGKILL");
    return { signaled: ownedPid };
  });

  const sup1 = await steps.run("supervision-process-gone", "phase reaches blocked/process-gone", async () => {
    const out = await waitForSupervisionPhase({
      sessionDir: sessionRoot,
      phases: ["blocked", "needs-human", "quarantined", "resumed"],
      timeoutMs: 90000,
      pollMs: 1000,
    });
    return { status: out.status, phase: out.report?.status === "observed" ? out.report.doc.phase : null,
             blocking: out.report?.status === "observed" ? out.report.doc.blocking : null,
             health: out.report?.status === "observed" ? out.report.health : null };
  });
  notes.push(`phase1 done: phase=${JSON.stringify(sup1?.phase)} blocking=${JSON.stringify(sup1?.blocking)}`);
} catch (e) {
  notes.push(`phase1 error: ${e?.name}: ${String(e?.message ?? e).slice(0, 300)}`);
}

writeJson(`/tmp/rc436r6-sessions/${label}-p1.json`, {
  label, ownedPid, steps: steps.items, notes,
  failed: notes.some((n) => n.includes("error")),
});
// Exit immediately: the in-process monitor must die so its lease expires.
process.exit(0);
