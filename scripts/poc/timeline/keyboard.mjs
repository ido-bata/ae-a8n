#!/usr/bin/env node
/**
 * Issue #509 / ADR-0010 — does pid-directed keyboard (`CGEventPostToPid`
 * via `input-post to-pid`) reach After Effects' timeline on a real
 * host, and does it do so without touching cursor, focus, or the user's
 * input stream?
 *
 * The 2026-12-03 input-independence matrix proved pid-posted keyboard
 * reaches an app's key window with zero side effects on a plain probe
 * window. This PoC asks the product question that matrix could not:
 * can the same channel express *timeline operations* inside real AE —
 * layer selection and CTI movement — and under what focus conditions?
 *
 * Oracles (both scripting readbacks, no pixel guessing):
 *   - `comp.layers()` `selected` flags: Up/Down arrows move the layer
 *     selection when the timeline responder has keyboard focus;
 *   - `comp.time()` frame: Left/Right/PageUp/PageDown/Home/End move
 *     the CTI when it does.
 *
 * Method:
 *   1. launch an OWNED AE instance with a consumer extension host that
 *      adds `poc.setCompTime` (fixture setup only — the built-in
 *      `comp.time` stays read-only);
 *   2. create a comp with three text layers, open it in the viewer,
 *      select layer 1, set a known CTI;
 *   3. per-key probe: reset selection+CTI, post one `to-pid` key press,
 *      read both oracles back;
 *   4. foreign-frontmost phase: activate Finder, repeat the probes —
 *      does pid-posted keyboard still land while a foreign app owns
 *      focus? (the user-concurrency question);
 *   5. record cursor position + frontmost app around every post.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/timeline/keyboard.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/keyboard-timeline-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");
const distMacSession = resolve(root, "dist", "driver", "runtime", "mac-session.js");
const cli = resolve(root, "dist", "cli.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { runInSession } = await import(distMacSession);

const POST_HELPER = "/tmp/ae-a8n-poc-input-post";
const POST_SWIFT = join(here, "..", "..", "isolated-session", "swift", "hid", "input-post.swift");
const CURSOR_HELPER = "/tmp/ae-a8n-poc-cursor-pos";
const CURSOR_SWIFT = join(here, "..", "..", "isolated-session", "swift", "display", "cursor-pos.swift");

const BASE_SECONDS = 3.0;
const LAYER_NAMES = ["kbtl-A", "kbtl-B", "kbtl-C"];
const DEFAULT_KEYS = ["right", "left", "pagedown", "pageup", "down", "up", "home", "end"];
const FOREIGN_KEYS = ["right", "down"];

function fail(message) {
  console.error(`poc-keyboard-timeline: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    keys: DEFAULT_KEYS,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
    settleMs: 4_000,
    postSettleMs: 800,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--keys") options.keys = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--settle-ms") options.settleMs = Number(argv[++i]);
    else if (arg === "--post-settle-ms") options.postSettleMs = Number(argv[++i]);
    else fail(`unknown argument: ${arg}`);
  }
  if (options.install === undefined) fail("--install <app dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

function emit(evidence, outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`evidence written: ${outPath}`);
}

function ensureHelper(helperPath, swiftPath) {
  if (existsSync(helperPath)) return helperPath;
  execFileSync("swiftc", ["-O", swiftPath, "-o", helperPath], { timeout: 180_000 });
  return helperPath;
}

function cursorPos(helper) {
  try {
    const out = execFileSync(helper, [], { timeout: 10_000, encoding: "utf8" }).trim();
    return JSON.parse(out);
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 120) };
  }
}

function frontmostApp() {
  try {
    return execFileSync("/usr/bin/osascript", [
      "-e",
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ], { timeout: 15_000, encoding: "utf8" }).trim();
  } catch (error) {
    return `error:${String(error?.message ?? error).slice(0, 120)}`;
  }
}

function activateApp(appPath) {
  try {
    execFileSync("/usr/bin/osascript", ["-e", `tell application "${appPath}" to activate`], { timeout: 15_000 });
    return true;
  } catch { return false; }
}

/** input-post helper call inside the session. */
function postKey(session, helper, pid, keyName, mods = "") {
  const args = ["to-pid", String(pid), "key", "press", "--key", keyName];
  if (mods !== "") args.push("--mods", mods);
  const result = runInSession(session, helper, args, { timeoutMs: 15_000 });
  if (result.status !== 0) {
    throw new Error(`input-post exit ${result.status}: ${(result.stderr || result.stdout).slice(0, 200)}`);
  }
  try { return JSON.parse(result.stdout); } catch { return { raw: result.stdout.slice(0, 200) }; }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);

  const evidence = {
    schema: "a8n.poc-keyboard-timeline/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    baseSeconds: BASE_SECONDS,
    layerNames: LAYER_NAMES,
    keys: options.keys,
    foreignKeys: FOREIGN_KEYS,
    steps: [],
    probes: [],
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 400)}`);
  };

  const install = resolveInstall(process.platform, { installDir: options.install });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason = `${preexisting.length} in-scope instance(s) already running`;
    emit(evidence, outPath);
    return;
  }

  const postHelper = ensureHelper(POST_HELPER, POST_SWIFT);
  const cursorHelper = ensureHelper(CURSOR_HELPER, CURSOR_SWIFT);
  step("helpers", { postHelper, cursorHelper });

  // --- Build the extension host script (no AE needed). ---
  const workdir = mkdtempSync(join(tmpdir(), "ae-a8n-kbtl-"));
  const extensionPath = join(here, "keyboard-extension.mjs");
  const hostScript = join(workdir, "a8n-kbtl-host.jsx");
  execFileSync(
    process.execPath,
    [cli, "extension", "build", "--extension", extensionPath, "--out", hostScript],
    { stdio: "pipe" },
  );
  step("extension-build", { hostScript });

  const appPath = install.executable.replace(/\/Contents\/MacOS\/.*/, "");
  let ae = null;
  try {
    ae = await AfterEffects.launch({
      installDir: options.install,
      hostScript,
      timeoutMs: options.timeoutMs,
      readinessTimeoutMs: options.readinessTimeoutMs,
    });
    step("launch", { pid: ae.recoveryTarget()?.pid ?? null, info: ae.info() });

    const target = ae.recoveryTarget();
    if (target === null) throw new Error("recoveryTarget() is null");
    const pid = target.pid;
    const session = target.session;
    step("recovery-target", { pid, sessionKind: session.kind });

    // Sustained activation: the key window needs the app active.
    activateApp(appPath);
    await sleep(options.settleMs);
    activateApp(appPath);
    await sleep(1000);

    const project = await ae.project();
    const compName = `poc-kbtl-${Date.now().toString(36)}`;
    const comp = await project.createComp({
      name: compName, width: 320, height: 240, duration: 10, frameRate: 30,
    });
    step("create-comp", { name: compName });

    // Three layers give the Up/Down selection oracle a direction to move.
    for (const layerName of LAYER_NAMES) {
      try {
        await comp.addTextLayer({ name: layerName, text: layerName });
      } catch (error) {
        step("add-layer-error", { layerName, error: String(error?.message ?? error).slice(0, 160) });
      }
    }
    // Workspace reset to すべてのパネル — same AX-menu mechanism as
    // scripts/poc/timeline/calibrate.mjs. A fresh launch restores whatever
    // workspace the install last used; the default docks the
    // Render Queue+Timeline group collapsed, leaving the panel bound
    // yet unreachable. Element-scoped clicks only: no cursor, no
    // shared input stream.
    try {
      const ws = execFileSync("/usr/bin/osascript", ["-e", `
        tell application "System Events"
          tell (first process whose unix id is ${pid})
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
            if wsItem is missing value then return "no-workspace-menu"
            set subNames to name of every menu item of menu 1 of wsItem
            set clicked to "not-found"
            repeat with i from 1 to count of subNames
              set n to item i of subNames
              if n starts with "すべてのパネル" then
                click menu item i of menu 1 of wsItem
                set clicked to n
                exit repeat
              end if
            end repeat
            delay 1.2
            set items2 to name of every menu item of menu 1 of menu bar item "ウィンドウ" of menu bar 1
            set activeName to "unknown"
            repeat with n in items2
              if n starts with "ワークスペース" and n contains "「" then
                set activeName to n
                exit repeat
              end if
            end repeat
            return "clicked=" & clicked & " active=" & activeName
          end tell
        end tell
      `], { timeout: 30_000, encoding: "utf8" });
      step("workspace-reset", { items: String(ws).trim().slice(0, 300) });
    } catch (error) {
      step("workspace-reset-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    await sleep(800);

    // Open the comp in its viewer so it is the active item — the
    // timeline panel binds to whatever comp is active when it opens.
    // (The workspace switch can close the viewer opened earlier, so
    // this runs after the reset, same ordering as calibrate.)
    try {
      await comp.openInViewer();
      step("open-in-viewer", { name: compName });
    } catch (error) {
      step("open-in-viewer-error", { error: String(error?.message ?? error).slice(0, 160) });
    }
    try {
      step("project-state", await project.state());
    } catch (error) {
      step("project-state-error", { error: String(error?.message ?? error).slice(0, 160) });
    }
    await sleep(1000);

    // Bind Timeline to this comp via the Window-menu item — an AXPress
    // on the menu item, not a pointer click. Element-scoped: no cursor,
    // no shared input stream. Click once per attempt and re-read the
    // item's bound-comp suffix until it names our comp.
    try {
      const tlName = execFileSync("/usr/bin/osascript", ["-e", `
        tell application "System Events"
          tell (first process whose unix id is ${pid})
            set frontmost to true
            delay 0.4
            set wmenu to menu 1 of menu bar item "ウィンドウ" of menu bar 1
            set want to "${compName}"
            set bindOut to "none"
            repeat with attempt from 1 to 4
              set c to count of menu items of wmenu
              set n to ""
              repeat with i from 1 to c
                set mi to menu item i of wmenu
                set n to name of mi
                if n starts with "タイムライン" then exit repeat
              end repeat
              if n is "" or n does not start with "タイムライン" then
                set bindOut to "no-timeline-item"
                exit repeat
              end if
              if n contains want then
                set bindOut to "bound:" & n
                exit repeat
              end if
              click menu item i of wmenu
              delay 1.0
            end repeat
            set c2 to count of menu items of wmenu
            repeat with i from 1 to c2
              set n2 to name of menu item i of wmenu
              if n2 starts with "タイムライン" then
                if bindOut is "none" then set bindOut to "final:" & n2
                exit repeat
              end if
            end repeat
            return bindOut
          end tell
        end tell
      `], { timeout: 45_000, encoding: "utf8" });
      step("timeline-bind", { item: String(tlName).trim().slice(0, 160) });
    } catch (error) {
      step("timeline-bind-error", { error: String(error?.message ?? error).slice(0, 200) });
    }
    await sleep(1500);

    // Raise the panel through AE's command dispatch as well — the menu
    // click binds, this unhides the docked group if a sibling tab is
    // in front.
    for (const cmdName of ["タイムライン", "Timeline"]) {
      try {
        const cmd = await ae.menuCommand(cmdName);
        const res = await cmd.execute();
        step("timeline-raise", { name: cmdName, durationMs: res.durationMs });
        break;
      } catch (error) {
        step("timeline-raise-miss", { name: cmdName, error: String(error?.message ?? error).slice(0, 160) });
      }
    }
    await sleep(1500);

    const setTime = (seconds) => ae.call("poc.setCompTime", { comp: compName, seconds });
    const selectedLayers = async () => {
      try {
        const layers = await comp.layers();
        return layers.filter((l) => l.selected === true).map((l) => l.name);
      } catch { return null; }
    };
    const resetFixture = async () => {
      try {
        await comp.selectLayers([LAYER_NAMES[0]]);
      } catch (error) {
        step("select-reset-error", { error: String(error?.message ?? error).slice(0, 160) });
      }
      await setTime(BASE_SECONDS);
      await sleep(300);
    };

    const sample = () => ({ cursor: cursorPos(cursorHelper), frontmost: frontmostApp() });

    const probeKey = async (keyName, phase, preKeys = []) => {
      await resetFixture();
      for (const pre of preKeys) {
        postKey(session, postHelper, pid, pre.key, pre.mods ?? "");
        await sleep(120);
      }
      const t0 = await comp.time();
      const sel0 = await selectedLayers();
      const before = sample();
      const receipt = postKey(session, postHelper, pid, keyName);
      await sleep(options.postSettleMs);
      const t1 = await comp.time();
      const sel1 = await selectedLayers();
      const after = sample();
      const deltaFrames = Math.round(((t1.frame ?? 0) - (t0.frame ?? 0)) * 100) / 100;
      const selDelta = JSON.stringify(sel0) !== JSON.stringify(sel1);
      const rec = {
        phase, key: keyName, preKeys,
        frameBefore: t0.frame, frameAfter: t1.frame, deltaFrames,
        selectedBefore: sel0, selectedAfter: sel1, selectionDelta: selDelta,
        cursorBefore: before.cursor, cursorAfter: after.cursor,
        frontmostBefore: before.frontmost, frontmostAfter: after.frontmost,
        receipt,
      };
      evidence.probes.push(rec);
      step(`probe-${phase}-${keyName}`, {
        preKeys: preKeys.length, deltaFrames, selectionDelta: selDelta,
        selectedBefore: sel0, selectedAfter: sel1,
        cursorBefore: before.cursor, cursorAfter: after.cursor,
        frontmostBefore: before.frontmost, frontmostAfter: after.frontmost,
      });
      return rec;
    };

    const frameMoved = (p) => Math.abs(p.deltaFrames) > 0.001;
    const selMoved = (p) => p.selectionDelta === true;
    const anyOracle = (p) => frameMoved(p) || selMoved(p);

    // --- Phase A0: keyboard-focus search. ---
    // The timeline responder only sees keys while it holds keyboard
    // focus inside AE. No pointer is allowed, so Tab presses (also
    // to-pid, equally non-interfering) cycle panel focus; after k Tabs
    // a Right arrow either moves comp.time (focus reached) or not.
    // First k with an oracle delta becomes the focus depth for Phase A.
    const MAX_TABS = 10;
    let focusDepth = -1;
    for (let k = 0; k <= MAX_TABS; k++) {
      const rec = await probeKey("right", "tab-search", Array.from({ length: k }, () => ({ key: "tab" })));
      if (anyOracle(rec)) {
        focusDepth = k;
        step("focus-found", { tabs: k, deltaFrames: rec.deltaFrames, selectionDelta: rec.selectionDelta });
        break;
      }
    }
    evidence.focusDepth = focusDepth;

    // --- Phase A: AE active — per-key oracles at the found depth. ---
    if (focusDepth >= 0) {
      activateApp(appPath);
      await sleep(800);
      for (const keyName of options.keys) {
        await probeKey(keyName, "ae-active", Array.from({ length: focusDepth }, () => ({ key: "tab" })));
      }
    } else {
      step("focus-not-found", { maxTabs: MAX_TABS });
      // Delivery canary at depth 0: Escape deselects layers inside AE —
      // an observable oracle that separates "keys not delivered" from
      // "delivered but no timeline responder focused".
      for (const keyName of ["escape", "down", "up"]) {
        await probeKey(keyName, "ae-active-canary", []);
      }
    }

    // --- Phase B: foreign app frontmost — same probes. ---
    try {
      execFileSync("/usr/bin/osascript", ["-e", 'tell application "Finder" to activate'], { timeout: 15_000 });
    } catch { /* recorded via frontmost samples */ }
    await sleep(1500);
    step("foreign-frontmost", { frontmost: frontmostApp() });
    for (const keyName of FOREIGN_KEYS) {
      await probeKey(keyName, "finder-frontmost",
        focusDepth > 0 ? Array.from({ length: focusDepth }, () => ({ key: "tab" })) : []);
    }

    // --- Phase C: modified-chord delivery canary ---
    // Cmd+S on the dirty untitled project opens AE's Save dialog — a
    // census-visible new window owned by our pid. This separates
    // "to-pid keyboard never reaches AE" from "reaches but no panel
    // responder had focus": menu key equivalents are app-level and do
    // not depend on which panel is focused.
    const ownedOnScreen = () => {
      const c = windowServerCensus(execFileCensusRunner());
      if (!c.available) return null;
      return c.windows.filter((w) => w.pid === pid && w.onScreen === true)
        .map((w) => ({ windowNumber: w.windowNumber ?? null, owner: w.owner ?? null, layer: w.layer ?? null }));
    };
    try {
      const winsBefore = ownedOnScreen();
      step("save-canary-pre", { ownedOnScreenWindows: winsBefore?.length ?? null });
      // Reactivate AE so the chord has the best chance of landing.
      activateApp(appPath);
      await sleep(800);
      const receipt = postKey(session, postHelper, pid, "s", "cmd");
      await sleep(3000);
      const winsAfter = ownedOnScreen();
      const beforeNums = new Set((winsBefore ?? []).map((w) => w.windowNumber));
      const added = (winsAfter ?? []).filter((w) => !beforeNums.has(w.windowNumber));
      const removed = (winsBefore ?? []).filter((w) => !(winsAfter ?? []).some((a) => a.windowNumber === w.windowNumber));
      step("save-canary-post", {
        receipt,
        windowsBefore: winsBefore?.length ?? null,
        windowsAfter: winsAfter?.length ?? null,
        addedWindows: added,
        removedWindows: removed.length,
      });
      evidence.saveCanary = { addedWindowCount: added.length, added };
      if (added.length > 0) {
        // A dialog opened: dismiss it so teardown is clean. System
        // Events `key code 53` is the same cleanup channel
        // scripts/poc/menu/channel.mjs used — one Escape, recorded honestly.
        try {
          execFileSync("/usr/bin/osascript", ["-e", `
            tell application "System Events"
              tell (first process whose unix id is ${pid})
                set frontmost to true
                delay 0.3
                key code 53
              end tell
            end tell
          `], { timeout: 15_000 });
          await sleep(1500);
          step("save-canary-dismiss", { windowsAfter: ownedOnScreen()?.length ?? null });
        } catch (error) {
          step("save-canary-dismiss-error", { error: String(error?.message ?? error).slice(0, 160) });
        }
      }
    } catch (error) {
      step("save-canary-error", { error: String(error?.message ?? error).slice(0, 200) });
    }

    // Verdicts.
    const aeActive = evidence.probes.filter((p) => p.phase === "ae-active");
    const canary = evidence.probes.filter((p) => p.phase === "ae-active-canary");
    const foreign = evidence.probes.filter((p) => p.phase === "finder-frontmost");
    const cursorMoved = evidence.probes.filter((p) => {
      const a = p.cursorBefore, b = p.cursorAfter;
      if ((a === null || a === undefined) || (b === null || b === undefined) || a.error || b.error) return false;
      return Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5;
    });
    evidence.verdict = {
      aeActiveKeysWithFrameDelta: aeActive.filter(frameMoved).map((p) => `${p.key}:${p.deltaFrames}`),
      aeActiveKeysWithSelectionDelta: aeActive.filter(selMoved).map((p) => p.key),
      foreignFrontmostKeysWithAnyDelta: foreign.filter(anyOracle).map((p) => `${p.key}:${p.deltaFrames}/sel:${p.selectionDelta}`),
      canaryKeysWithAnyDelta: canary.filter(anyOracle).map((p) => `${p.key}:${p.deltaFrames}/sel:${p.selectionDelta}`),
      probesWithCursorMotion: cursorMoved.map((p) => `${p.phase}:${p.key}`),
      probesWithFrontmostChange: evidence.probes
        .filter((p) => p.frontmostBefore !== p.frontmostAfter)
        .map((p) => `${p.phase}:${p.key}:${p.frontmostBefore}->${p.frontmostAfter}`),
    };
    evidence.outcome =
      aeActive.some(anyOracle)
        ? (foreign.some(anyOracle) ? "verified-foreign-frontmost" : "verified-ae-active-only")
        : (canary.some(anyOracle)
          ? "keys-delivered-no-timeline-binding"
          : ((evidence.saveCanary?.addedWindowCount ?? 0) > 0
            ? "chords-delivered-plain-keys-dead"
            : "no-oracle-delta"));
  } finally {
    if (ae !== null) {
      try { await ae.close({ unsavedChanges: "discard" }); } catch { /* postflight reports */ }
    }
    step("closed", {});
  }

  const post = inScopeAEPids(install);
  evidence.postflight = { remainingInScopePids: post };
  emit(evidence, outPath);
  console.log(`outcome: ${evidence.outcome}`);
}

main().catch((error) => {
  console.error(`poc-keyboard-timeline: ${error?.stack ?? error}`);
  process.exit(1);
});
