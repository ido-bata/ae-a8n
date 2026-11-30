/**
 * Run-7 fixture prep (NOT a scored scenario): convert the AE-2026-format
 * fixture (v26.5.3, triggers a project-conversion notice modal in AE 27)
 * into an AE-2027-native fixture.aep via app.project.save(File).
 *
 * The conversion notice does not block ExtendScript, so openProject +
 * rc436.fixtureSave run with it up; the saved file is then verified in a
 * FRESH launch where the notice must not appear at all.
 */
import { AfterEffects } from "@ido-bata/ae-a8n";
import { execFileSync } from "node:child_process";

const SRC = process.argv[2]; // v26 fixture copy to open
const DST = process.argv[3]; // native fixture.aep target
const sessionRoot = "/tmp/rc436r9-sessions/fixture-convert";
const HOST_SCRIPT = "/tmp/rc436r9-consumer/ext/rc436-host.jsx";

function winTitles(pid) {
  try {
    const out = execFileSync("swift", ["/tmp/rc436r9-consumer/harness/winlist.swift", String(pid)], { encoding: "utf-8" });
    return JSON.parse(out).map((w) => w.title).filter(Boolean);
  } catch (e) {
    return [`unreadable: ${e}`];
  }
}

let ae = null;
try {
  ae = await AfterEffects.launch({
    sessionRoot,
    installDir: "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027",
    readinessTimeoutMs: 180000,
    timeoutMs: 60000,
    recoveryGraceMs: 60000,
    hostScript: HOST_SCRIPT,
  });
  const own = ae.ownership?.();
  console.log("ownership:", JSON.stringify(own));
  if (own?.kind !== "owned") throw new Error("not an owned session");

  const t0 = Date.now();
  const p = await ae.openProject(SRC, { unsavedChanges: "discard" });
  console.log(`openProject ${Date.now() - t0}ms`);
  const info = await p.info();
  console.log("project info:", JSON.stringify({ file: info.file, name: info.name, itemCount: info.itemCount }));

  // Window census with the (expected) conversion notice possibly up.
  const pid = Number(/pid (\d+)/.exec(String(own.evidence))?.[1]);
  console.log("host pid:", pid);
  if (pid) console.log("windows@open:", JSON.stringify(winTitles(pid)));

  const r = await ae.call("rc436.fixtureSave", { path: DST }, { timeoutMs: 60000 });
  console.log("fixtureSave:", JSON.stringify(r));

  const state = await ae.call("rc436.projectState", {}, { timeoutMs: 30000 });
  console.log("projectState:", JSON.stringify(state));

  const t1 = Date.now();
  const res = await ae.close({ unsavedChanges: "discard" });
  console.log(`close ${Date.now() - t1}ms`, JSON.stringify(res));
  ae = null;
  console.log("CONVERT-OK");
} catch (e) {
  console.log("CONVERT-FAIL:", e?.name, String(e?.message ?? e).slice(0, 600));
  if (ae) { try { await ae.close({ unsavedChanges: "discard" }); } catch {} }
  process.exit(1);
}
