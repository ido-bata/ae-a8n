import { AfterEffects, TERMINATE_PERMIT } from "@ido-bata/ae-a8n";
const sessionRoot = "/tmp/rc-r13-sessions/diag-quit2";
import { FIXTURE as FIX } from "./lib.mjs";
const FIXTURE = FIX.path;
const ae = await AfterEffects.launch({
  sessionRoot, installDir: "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027",
  hostScript: "/tmp/rc-r13-consumer/ext/rc436-diag.jsx",
  readinessTimeoutMs: 180000, timeoutMs: 60000, recoveryGraceMs: 60000,
});
console.log("launched owned=", ae.ownership?.()?.kind);
const p = await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
console.log("state:", JSON.stringify(await p.state()));
try {
  const r = await ae.call("rc436.diagQuitSteps", {});
  console.log("diag:", JSON.stringify(r, null, 1));
} catch (e) { console.log("diag threw:", e?.name, String(e?.message).slice(0,300)); }
await new Promise(r=>setTimeout(r,3000));
try {
  const rep = await AfterEffects.terminate({ sessionRoot, installDir: "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027",
    permit: TERMINATE_PERMIT, force: true, gracefulTimeoutMs: 15000, deadlineMs: 60000 });
  console.log("terminate:", rep.outcome, rep.method);
} catch(e){ console.log("terminate refused:", e?.name, String(e?.message).slice(0,200)); }
process.exit(0);
