// #730 B1 on the owned one-shot route (#742/#744): response-loss recovery.
//   1. owned launch with a marker-writing extension host script
//   2. b1.mark sleeps 4s inside AE; we SIGSTOP the owned pid once the job
//      is claimed, so no heartbeat and no result can be published
//   3. caller deadline (800ms) expires -> UNKNOWN, bounded return
//   4. SIGCONT; the in-flight script finishes and publishes its result once
//   5. independent oracle: marker file line count == 1 (exactly-once),
//      ledger resolves the single job id, no resend
//   6. next job on the same session succeeds; close reclaims the instance
//   node b1-response-loss.mjs
import { mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIST = "/tmp/a8n-080-final/consumer/dist/index.js";
const { AfterEffects, InAeReceiverTransport } = await import(DIST);

const AE_INSTALL = "/Applications/Adobe After Effects 2026";
const MANIFEST = "/tmp/a8n-080-final/plugin-out/A8NReceiver.artifact.json";
const HOST_SCRIPT = "/Users/rebui/work/ae-a8n/.tmp/runs/742-verify/b1-host.js";
const SESSION = "/Users/rebui/work/ae-a8n/.tmp/runs/final-080/verify/session-b1";
const MARKER = "/Users/rebui/work/ae-a8n/.tmp/runs/final-080/verify/b1-marker.txt";
writeFileSync(MARKER, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`+${String(Date.now() - t0).padStart(6)}ms`, ...a);

const channelDir = mkdtempSync(join(tmpdir(), "a8n-b1-chan-"));
const owned = new InAeReceiverTransport({
  ownedInstance: true,
  channelDir,
  aeInstallDir: AE_INSTALL,
  platform: "darwin",
  pluginArtifact: MANIFEST,
  heartbeatWaitMs: 300_000,
});
log("launching owned instance…");
const ae = await AfterEffects.launch({
  sessionRoot: SESSION,
  transport: owned,
  hostScript: HOST_SCRIPT,
  timeoutMs: 300_000,
});
const pid = owned.ownedProcess()?.pid;
log("owned pid:", pid, "methods:", ae.extensionMethods().join(","));
if (pid === null) throw new Error("no owned pid");

log("ping:", await ae.call("b1.ping"));

// --- send the wedged job; SIGSTOP the owned pid once claimed ---
const callPromise = ae.call("b1.mark", { markerPath: MARKER, ms: 4000 }, { timeoutMs: 800 })
  .then((v) => ({ ok: v }))
  .catch((e) => ({ err: `${e?.name}: ${String(e?.message ?? e).slice(0, 140)}` }));

const outbox = join(channelDir, "outbox");
let claimedFile = null;
for (let i = 0; i < 400 && claimedFile === null; i++) {
  if (existsSync(outbox)) {
    for (const f of readdirSync(outbox)) {
      if (!f.endsWith(".state.json")) continue;
      try {
        const s = JSON.parse(readFileSync(join(outbox, f), "utf8"));
        if (s.state === "claimed" || s.status === "claimed") { claimedFile = f; break; }
      } catch { /* partial write */ }
    }
  }
  if (claimedFile === null) await sleep(25);
}
if (claimedFile === null) throw new Error("job never reached claimed state");
log("job claimed:", claimedFile, "— SIGSTOP owned pid", pid);
process.kill(pid, "SIGSTOP");
const stoppedAt = Date.now();

const result = await callPromise;
log("call returned after", Date.now() - stoppedAt, "ms of stop:", JSON.stringify(result));

// Keep the host frozen well past the in-AE sleep so the result provably
// could not have been published during the caller's wait.
await sleep(2500);
log("SIGCONT owned pid", pid);
process.kill(pid, "SIGCONT");

// Wait for the late result + marker write (sleep resumes with ~remaining time).
let markerLines = 0;
for (let i = 0; i < 600; i++) {
  if (existsSync(MARKER)) {
    markerLines = readFileSync(MARKER, "utf8").split("\n").filter((l) => l.trim() !== "").length;
  }
  if (markerLines > 0) break;
  await sleep(100);
}
log("marker lines:", markerLines);

// Give the pump a moment, then read the ledger.
await sleep(1500);
const ledgerPath = join(channelDir, "ledger.json");
const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) : null;
log("ledger:", JSON.stringify(ledger).slice(0, 600));

// Next job on the same session — proves recovery without resend.
const pong = await ae.call("b1.ping");
log("next job b1.ping:", pong);
markerLines = readFileSync(MARKER, "utf8").split("\n").filter((l) => l.trim() !== "").length;
log("marker lines after next job:", markerLines, markerLines === 1 ? "EXACTLY-ONCE-PASS" : "EXACTLY-ONCE-FAIL");

try { await ae.close({ unsavedChanges: "discard" }); } catch (e) { log("close:", String(e?.message ?? e).slice(0, 120)); }
log("DONE");
