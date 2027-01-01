// #752 real-host verification: owned route, deadline -> quarantine ->
// automatic identity-bound stop of the owned AE -> reclaim -> next
// launch on the same channelDir -> next job succeeds. Public API only.
//   node auto-stop.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIST = "/tmp/a8n-080-r2/consumer/dist/index.js";
const { AfterEffects, InAeReceiverTransport } = await import(DIST);

const AE_INSTALL = "/Applications/Adobe After Effects 2026";
const HOST_SCRIPT = "/Users/rebui/work/ae-a8n/.tmp/runs/742-verify/b1-host.js";
const SESSION = "/Users/rebui/work/ae-a8n/.tmp/runs/refreeze-080/verify/session-auto2";
const MARKER = "/Users/rebui/work/ae-a8n/.tmp/runs/refreeze-080/verify/marker.txt";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`+${String(Date.now() - t0).padStart(7)}ms`, ...a);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const channelDir = mkdtempSync(join(tmpdir(), "a8n-752-chan-"));
log("channelDir:", channelDir);

const owned = new InAeReceiverTransport({
  ownedInstance: true,
  channelDir,
  aeInstallDir: AE_INSTALL,
  platform: "darwin",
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
log("owned pid:", pid);
if (pid === null) throw new Error("no owned pid");

log("ping:", await ae.call("b1.ping"));

// Wedged job: sleeps 120s inside AE; caller deadline 1s -> UNKNOWN.
const callP = ae.call("b1.mark", { markerPath: MARKER, ms: 120_000 }, { timeoutMs: 1_000 })
  .then((v) => ({ ok: v }))
  .catch((e) => ({ err: `${e?.name}: ${String(e?.message ?? e).slice(0, 160)}` }));

// Wait for quarantine (inFlightDropGrace after expiry).
let quarantined = false;
for (let i = 0; i < 1500; i++) {
  if (owned.quarantine() !== null) { quarantined = true; break; }
  await sleep(100);
}
log("quarantine:", quarantined, JSON.stringify(owned.quarantine()));
if (!quarantined) throw new Error("never quarantined");
const tq = Date.now();

// The owned stop grace (2s) then fires the identity-bound terminate.
let goneAt = null;
for (let i = 0; i < 600; i++) {
  if (!pidAlive(pid)) { goneAt = Date.now(); break; }
  await sleep(100);
}
if (goneAt === null) throw new Error(`owned pid ${pid} still alive 60s after quarantine`);
log(`owned pid ${pid} GONE at +${goneAt - tq}ms after quarantine`);

const callResult = await callP;
log("wedged call result:", JSON.stringify(callResult));

// Session close: ownedProcess already reclaimed -> no second signal.
try { await ae.close(); } catch (e) { log("ae.close:", String(e?.message ?? e).slice(0, 140)); }
log("session closed");

// Next launch on the SAME channelDir: reconcile must resolve the
// claimed ledger entry via owner-process loss, then a new owned
// instance must answer and run the next job.
const owned2 = new InAeReceiverTransport({
  ownedInstance: true,
  channelDir,
  aeInstallDir: AE_INSTALL,
  platform: "darwin",
  heartbeatWaitMs: 300_000,
});
log("relaunching owned instance on same channelDir…");
const ae2 = await AfterEffects.launch({
  sessionRoot: SESSION + "-2",
  transport: owned2,
  hostScript: HOST_SCRIPT,
  timeoutMs: 300_000,
});
log("relaunch OK, owned pid:", owned2.ownedProcess()?.pid);
const ping2 = await ae2.call("b1.ping");
log("next job b1.ping:", JSON.stringify(ping2));
await ae2.close();
log("DONE — AUTO-STOP-PASS");
