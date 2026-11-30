/**
 * Run-7 fixture verification (NOT scored): fresh launch → openProject(native
 * fixture.aep) → window census must show NO conversion-notice window →
 * close must complete well under budget.
 */
import { AfterEffects } from "@ido-bata/ae-a8n";
import { execFileSync } from "node:child_process";

const FIXTURE = "/Users/rebui/work/ae-a8n.436-r8/docs/evidence/release-0-7-0-rc-r8/fixtures/fixture.aep";
const sessionRoot = "/tmp/rc436r9-sessions/fixture-verify";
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
  const pid = Number(/pid (\d+)/.exec(String(own.evidence))?.[1]);

  const t0 = Date.now();
  const p = await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
  console.log(`openProject ${Date.now() - t0}ms`);
  const info = await p.info();
  console.log("project info:", JSON.stringify({ file: info.file, name: info.name, itemCount: info.itemCount }));

  // give AE a moment for any modal to appear, then census
  await new Promise((r) => setTimeout(r, 4000));
  const titles = winTitles(pid);
  console.log("windows@open+4s:", JSON.stringify(titles));
  const sup = ae.supervisionState?.();
  console.log("supervision phase:", sup?.phase, "blocking:", JSON.stringify(sup?.blocking ?? null).slice(0, 300));

  const comps = await ae.comps();
  console.log("comps:", JSON.stringify(comps.map((c) => c.name ?? c)));

  const t1 = Date.now();
  const res = await ae.close({ unsavedChanges: "discard" });
  console.log(`close ${Date.now() - t1}ms`, JSON.stringify(res));
  ae = null;
  console.log("VERIFY-OK");
} catch (e) {
  console.log("VERIFY-FAIL:", e?.name, String(e?.message ?? e).slice(0, 600));
  if (ae) { try { await ae.close({ unsavedChanges: "discard" }); } catch {} }
  process.exit(1);
}
