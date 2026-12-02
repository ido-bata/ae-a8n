import { AfterEffects } from "/Users/rebui/work/ae-a8n/dist/index.js";
const sessionRoot = "/tmp/a8n-modal-ladder";
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now()-t0)/1000).toFixed(1)}s]`, ...a);
try {
  const ae = await AfterEffects.launch({
    installDir: "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app",
    sessionRoot,
    readinessTimeoutMs: 150_000,
    timeoutMs: 20_000,
  });
  log("LAUNCH_OK", JSON.stringify(ae.info()));
  log("calling showModalDialog (expect internal timeout -> GUI recovery -> resolve)");
  const r = await ae.showModalDialog("a8n modal-ladder real-host proof #510", { timeoutMs: 15_000 });
  log("MODAL_RESOLVED", JSON.stringify(r ?? null));
  // follow-up call proves host still healthy after recovery
  log("post-recovery info:", JSON.stringify(ae.info()));
  await ae.close();
  log("CLOSED");
} catch (e) {
  log("FAIL", e.name, e.code ?? "", String(e.message).slice(0, 600));
  if (e.nextActions) log("NEXT", JSON.stringify(e.nextActions).slice(0, 1000));
}
