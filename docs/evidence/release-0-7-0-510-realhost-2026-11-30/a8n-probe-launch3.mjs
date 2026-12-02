import { AfterEffects } from "/Users/rebui/work/ae-a8n/dist/index.js";
const sessionRoot = "/tmp/a8n-modal-probe3";
try {
  const ae = await AfterEffects.launch({
    installDir: "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app",
    sessionRoot,
    readinessTimeoutMs: 150_000,
    timeoutMs: 30_000,
  });
  console.log("LAUNCH_OK", ae.info());
  await ae.close();
} catch (e) {
  console.log("LAUNCH_FAIL", e.name, e.code ?? "", String(e.message).slice(0, 500));
  if (e.nextActions) console.log("NEXT", JSON.stringify(e.nextActions).slice(0, 800));
  if (e.readiness) console.log("READINESS", JSON.stringify(e.readiness).slice(0, 1200));
}
