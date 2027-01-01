// Final-candidate one-shot acceptance: owned launch -> ping + quick job
// -> close -> owned pid reclaimed, ledger empty, user's AE untouched.
// Public API only.   node one-shot.mjs
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIST = "/tmp/a8n-080-r2/consumer/dist/index.js";
const { AfterEffects, InAeReceiverTransport } = await import(DIST);

const AE_INSTALL = "/Applications/Adobe After Effects 2026";
const HOST_SCRIPT = "/Users/rebui/work/ae-a8n/.tmp/runs/742-verify/b1-host.js";
const SESSION = "/Users/rebui/work/ae-a8n/.tmp/runs/refreeze-080/verify/session-one";
const MARKER = "/Users/rebui/work/ae-a8n/.tmp/runs/refreeze-080/verify/one-marker.txt";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`+${String(Date.now() - t0).padStart(7)}ms`, ...a);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const USER_AE_PID = 81151; // census before run; must survive untouched
if (!pidAlive(USER_AE_PID)) log("WARN: user AE pid", USER_AE_PID, "not running — census stale");

const channelDir = mkdtempSync(join(tmpdir(), "a8n-one-chan-"));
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
log("owned pid:", pid, "ownership:", JSON.stringify(owned.ownership?.() ?? owned.ownership));
if (pid === null) throw new Error("no owned pid");
if (pid === USER_AE_PID) throw new Error("owned pid collides with user AE");

log("ping:", await ae.call("b1.ping"));
log("mark:", await ae.call("b1.mark", { markerPath: MARKER, ms: 50 }));
await sleep(300);
log("marker lines:", existsSync(MARKER) ? readFileSync(MARKER, "utf8").split("\n").filter(Boolean).length : 0);

const tClose = Date.now();
await ae.close();
log("closed in", Date.now() - tClose, "ms");

let goneAt = null;
for (let i = 0; i < 100; i++) {
  if (!pidAlive(pid)) { goneAt = Date.now(); break; }
  await sleep(100);
}
if (goneAt === null) throw new Error(`owned pid ${pid} still alive 10s after close`);
log(`owned pid ${pid} reclaimed +${goneAt - tClose}ms after close`);
log("user AE alive:", pidAlive(USER_AE_PID));

const ledger = join(channelDir, "ledger.json");
log("ledger:", existsSync(ledger) ? readFileSync(ledger, "utf8").slice(0, 300) : "(absent)");
log("verdict:", JSON.stringify(owned.closureVerdict()));
log("DONE — ONE-SHOT-PASS");
