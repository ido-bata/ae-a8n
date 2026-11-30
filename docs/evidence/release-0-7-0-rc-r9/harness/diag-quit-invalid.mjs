/**
 * Diagnostic (NOT an RC scenario attempt — no ledger row):
 * isolate which host statement throws ReferenceError "オブジェクトが無効です"
 * inside methods["app.quit"] on AE 27.0x78 after a dirty fixture project.
 * Public surface only: AfterEffects.launch + ae.* / ae.call.
 */
import { AfterEffects, TERMINATE_PERMIT } from "@ido-bata/ae-a8n";
import { execFileSync } from "node:child_process";

const sessionRoot = "/tmp/rc436r9-sessions/diag-quit";
const FIXTURE = "/Users/rebui/work/ae-a8n.436-r8/docs/evidence/release-0-7-0-rc-r8/fixtures/fixture.aep";

const ae = await AfterEffects.launch({
  sessionRoot,
  installDir: "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027",
  readinessTimeoutMs: 180000,
  timeoutMs: 60000,
  recoveryGraceMs: 60000,
});
console.log("launched, ownership=", ae.ownership?.()?.kind);

const p = await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
console.log("state after open:", JSON.stringify(await p.state()));

// Step A: close the project alone through the public project.close method.
try {
  const r = await ae.call("project.close", { save: false, discardUnsavedChanges: true });
  console.log("project.close ok:", JSON.stringify(r));
} catch (e) {
  console.log("project.close threw:", e?.name, String(e?.message).slice(0, 200));
}
try {
  const st = await ae.call("project.state", {});
  console.log("state after project.close:", JSON.stringify(st));
} catch (e) {
  console.log("project.state threw:", e?.name, String(e?.message).slice(0, 200));
}

// Step B: now quit — guard should see successor/untitled state.
try {
  const r = await ae.call("app.quit", { discardUnsavedChanges: true });
  console.log("app.quit returned:", JSON.stringify(r));
} catch (e) {
  console.log("app.quit threw:", e?.name, String(e?.message).slice(0, 300));
}

// Give AE a moment; if still alive, terminate via public path.
await new Promise((r) => setTimeout(r, 8000));
try {
  const t = ae.recoveryTarget?.();
  console.log("recoveryTarget:", JSON.stringify(t));
  if (t?.pid) {
    try { process.kill(t.pid, 0); console.log("host still alive pid", t.pid); } catch { console.log("host gone"); }
  }
} catch {}
try {
  const report = await AfterEffects.terminate({
    sessionRoot,
    installDir: "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027",
    permit: TERMINATE_PERMIT,
    force: true,
    gracefulTimeoutMs: 15000,
    deadlineMs: 60000,
  });
  console.log("terminate:", report.outcome, report.method);
} catch (e) {
  console.log("terminate refused:", e?.name, String(e?.message).slice(0, 200));
}
process.exit(0);
