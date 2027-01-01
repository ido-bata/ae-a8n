#!/usr/bin/env node
/**
 * Interactive hold for #509 geometry work: launches owned AE, opens the
 * fixture project, creates a comp with two text layers, parks the main
 * window, prints the pid, then idles so follow-up probes (axwalk,
 * input-drag, comp.time reads) can run against the live instance.
 *
 * NOT a proof artifact — a scratch holder. Quit AE by hand afterwards.
 *
 *   node scripts/poc/timeline/hold.mjs \
 *     --install "/path/to/Adobe After Effects 2027" \
 *     [--project fixture.aep] [--hold-ms 1800000]
 */
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const api = await import(resolve(root, "dist", "index.js"));
const { AfterEffects } = api;
const { psProcesses } = await import(resolve(root, "dist", "driver", "hosts", "host-processes.js"));
const { resolveInstall } = await import(resolve(root, "dist", "driver", "hosts", "install-path.js"));

function fail(m) { console.error(`poc-timeline-hold: ${m}`); process.exit(2); }

const argv = process.argv.slice(2);
const opt = { install: undefined, project: undefined, holdMs: 1_800_000, readinessTimeoutMs: 240_000 };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--install") opt.install = argv[++i];
  else if (a === "--project") opt.project = argv[++i];
  else if (a === "--hold-ms") opt.holdMs = Number(argv[++i]);
  else if (a === "--readiness-timeout-ms") opt.readinessTimeoutMs = Number(argv[++i]);
  else fail(`unknown arg ${a}`);
}
if (opt.install === undefined) fail("--install required");

const install = resolveInstall(process.platform, { installDir: opt.install });
const pre = psProcesses().filter((p) => p.executable === install.executable).map((p) => p.pid);
if (pre.length > 0) fail(`in-scope AE already running: ${pre.join(",")}`);

const transport = new api.ScriptInvocationTransport({ install });
const launchOptions = { transport, timeoutMs: 600_000, readinessTimeoutMs: opt.readinessTimeoutMs };

const launchPromise = AfterEffects.launch(launchOptions).then(
  (v) => ({ ok: true, value: v }),
  (e) => ({ ok: false, error: e }),
);
const outcome = await launchPromise;
if (!outcome.ok) fail(`launch failed: ${outcome.error?.message ?? outcome.error}`);
const ae = outcome.value;
const target = ae.recoveryTarget();
console.log(`LAUNCHED pid=${target?.pid} session=${target?.session?.kind}`);

await new Promise((r) => setTimeout(r, 5000));
const appPath = install.executable.replace(/\/Contents\/MacOS\/.*/, "");
try {
  execFileSync("/usr/bin/osascript", ["-e", `tell application "${appPath}" to activate`], { timeout: 15_000 });
} catch { /* activation is best-effort */ }

if (opt.project !== undefined) {
  await ae.openProject(resolve(opt.project), { unsavedChanges: "discard" });
  console.log("project opened");
}
const project = await ae.project();
const compName = `poc-hold-${Date.now().toString(36)}`;
const comp = await project.createComp({ name: compName, width: 320, height: 240, duration: 10, frameRate: 30 });
await comp.addTextLayer({ name: "hold-AAA", text: "AAA" });
await comp.addTextLayer({ name: "hold-BBB", text: "BBB" });
await comp.openInViewer();
console.log(`COMP ${compName} ready; holding ${Math.round(opt.holdMs / 1000)}s`);

// Reset to the すべてのパネル workspace first — the デフォルト
// workspace XML shows the Render Queue+Timeline dock group collapsed
// (Sub2Vis=false); see poc-timeline-calibrate.
try {
  execFileSync("/usr/bin/osascript", ["-e", `
    tell application "System Events"
      tell (first process whose unix id is ${target?.pid ?? -1})
        set frontmost to true
        delay 0.4
        set wsItem to missing value
        set items_ to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
        repeat with n in items_
          if n starts with "ワークスペース" then
            set wsItem to menu item n of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            exit repeat
          end if
        end repeat
        if wsItem is not missing value then
          set subNames to name of every menu item of menu 1 of wsItem
          repeat with n in subNames
            if n is "すべてのパネル" then
              click menu item n of menu 1 of wsItem
              exit repeat
            end if
          end repeat
        end if
      end tell
    end tell
  `], { timeout: 30_000 });
  console.log("workspace-reset: Window>ワークスペース>すべてのパネル clicked");
} catch (e) {
  console.log(`workspace-reset error: ${e?.message ?? e}`);
}
await new Promise((r) => setTimeout(r, 800));

// Bind the Timeline panel to this comp — measured requirement on AE
// 2027: the panel can be open yet bound to "(なし)", in which case
// comp.time never responds to ruler gestures.
try {
  execFileSync("/usr/bin/osascript", ["-e", `
    tell application "System Events"
      tell (first process whose unix id is ${target?.pid ?? -1})
        set frontmost to true
        delay 0.4
        set items_ to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
        repeat with n in items_
          if n starts with "タイムライン" then
            click menu item n of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            exit repeat
          end if
        end repeat
      end tell
    end tell
  `], { timeout: 30_000 });
  console.log("timeline-bind: Window>タイムライン clicked");
} catch (e) {
  console.log(`timeline-bind error: ${e?.message ?? e}`);
}

// Park the window at a known position via windowOps.
try {
  const wops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
  const moved = await wops.move({ x: 80, y: 60 });
  console.log(`window-park verdict=${moved?.verdict} frame=${JSON.stringify(moved?.after?.window?.frame)}`);
} catch (e) {
  console.log(`window-park error: ${e?.message ?? e}`);
}

const deadline = Date.now() + opt.holdMs;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 5_000));
}
console.log("hold expired; leaving AE running (quit by hand)");
