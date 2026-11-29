// Real-host verification for #471: session.close / app.quit after
// project.open + dirty must not throw ReferenceError on AE 2027.
import { AfterEffects } from "/Users/rebui/work/ae-a8n.471/dist/index.js";
import { execFileSync } from "node:child_process";

const FIXTURE = "/Users/rebui/work/ae-a8n.471/docs/evidence/release-0-7-0-rc-r4/fixtures/fixture.aep";
const INSTALL = "/Applications/Adobe After Effects 2027";
const ROOT = "/Users/rebui/work/ae-a8n.471/docs/evidence/release-0-7-0-471";

function ae2027Pids() {
  try {
    const out = execFileSync("pgrep", ["-f", "Adobe After Effects 2027.app/Contents/MacOS/After Effects"], { encoding: "utf-8" });
    return out.trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function stamp(label, t0) {
  console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${label}`);
}

const t0 = Date.now();
console.log("ae2027 pids before:", ae2027Pids());

// --- Session A: open -> dirty -> close(discard)  (the RC-S1 repro) ---
let ae = await AfterEffects.launch({
  installDir: INSTALL,
  sessionRoot: `${ROOT}/session-a`,
  readinessTimeoutMs: 150_000,
});
stamp(`launched, ownership=${ae.ownership().kind} version=${ae.info().version} build=${ae.info().build}`, t0);

let project = await ae.openProject(FIXTURE);
stamp("project.open ok", t0);

await project.createComp({ name: "Verify471A", width: 16, height: 16, duration: 1, frameRate: 24 });
const state = await project.state();
stamp(`dirty after createComp: ${state.dirty}`, t0);

const closeA = await ae.close({ unsavedChanges: "discard" });
stamp(`session.close(discard) -> ${JSON.stringify(closeA)}`, t0);
console.log("ae2027 pids after close A:", ae2027Pids());

// --- Session B: open -> dirty -> openProject(discard) -> close(discard) ---
ae = await AfterEffects.launch({
  installDir: INSTALL,
  sessionRoot: `${ROOT}/session-b`,
  readinessTimeoutMs: 150_000,
});
stamp(`relaunched, ownership=${ae.ownership().kind}`, t0);

project = await ae.openProject(FIXTURE);
await project.createComp({ name: "Verify471B", width: 16, height: 16, duration: 1, frameRate: 24 });
stamp("dirty again; now openProject same file with discard", t0);
await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
stamp("project.open over dirty project ok (closeProjectWithoutSaving 'opening another project')", t0);
await project.createComp({ name: "Verify471B2", width: 16, height: 16, duration: 1, frameRate: 24 });
const closeB = await ae.close({ unsavedChanges: "discard" });
stamp(`session.close(discard) -> ${JSON.stringify(closeB)}`, t0);
console.log("ae2027 pids after close B:", ae2027Pids());
console.log("DONE");
