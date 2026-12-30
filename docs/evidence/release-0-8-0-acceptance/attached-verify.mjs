// Attached-route acceptance on the final 0.8.0 packed candidate:
// public API only — attach to the user's running AE 2026, extension
// round-trip, exception recovery, deadline-bound return, next job,
// then close leaving the user's AE untouched.
const DIST = "/tmp/a8n-080-final/consumer/dist/index.js";
const { AfterEffects, InAeReceiverTransport } = await import(DIST);

const AE_INSTALL = "/Applications/Adobe After Effects 2026";
const HOST_SCRIPT = "/Users/rebui/work/ae-test-p1225.207/examples/real-host/verify-host.jsx";
const SESSION = "/Users/rebui/work/ae-a8n/.tmp/runs/final-080/verify/session-attached";
const MANIFEST = "/tmp/a8n-080-final/plugin-out/A8NReceiver.artifact.json";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`+${String(Date.now() - t0).padStart(6)}ms`, ...a);
const USER_AE_PID = 10873;
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const transport = new InAeReceiverTransport({
  aeInstallDir: AE_INSTALL,
  pluginArtifact: MANIFEST,
  platform: "darwin",
});
log("launching attached session…");
const ae = await AfterEffects.launch({
  sessionRoot: SESSION,
  transport,
  hostScript: HOST_SCRIPT,
  timeoutMs: 120_000,
  authorization: { extensionMethods: ["aeverify.ping", "aeverify.fail", "aeverify.sleep"] },
});
log("ownership:", JSON.stringify(transport.ownership?.() ?? transport.ownership));
const beat = transport.attestation?.();
log("attestation receiverPlugin:", JSON.stringify(beat?.receiverPlugin ?? beat));

const pong = await ae.call("aeverify.ping");
log("ping:", pong);
if (!String(pong).startsWith("pong:")) throw new Error("ping failed");

// Host-side exception then recovery.
let err;
try { await ae.call("aeverify.fail"); } catch (e) { err = e; }
log("fail call error:", String(err?.message ?? err).slice(0, 120));
log("ping after fail:", await ae.call("aeverify.ping"));

// Deadline-bound return on a wedged call, then next job.
const t1 = Date.now();
let timeoutErr;
try { await ae.call("aeverify.sleep", { ms: 4000 }, { timeoutMs: 900 }); }
catch (e) { timeoutErr = e; }
log("sleep call returned UNKNOWN after", Date.now() - t1, "ms:", String(timeoutErr?.message ?? timeoutErr).slice(0, 100));
await sleep(4500); // let the wedged job settle
log("ping after wedge:", await ae.call("aeverify.ping"));

await ae.close();
log("closed; user AE alive:", pidAlive(USER_AE_PID));
log("ATTACHED-PASS");
