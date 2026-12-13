#!/usr/bin/env node
/**
 * Issue #509/#580/#360 real-host probe: does the menu-invoke VEHICLE
 * work end-to-end on real After Effects — resolve → press → observed
 * effect → restore? The A-SAFETY gate (`src/menus/gate.ts`) is the
 * controller-level policy; this PoC exercises `MacMenuSurface.
 * invokeMenuItem` directly (lease + audit + pid/session re-checks +
 * in-session title re-verification), which is the transport the gate
 * would open. It does NOT flip the gate.
 *
 * Method: pick a checkable item anywhere in the menu tree (AE's
 * toggles live in nested submenus — Composition > Preview > *,
 * Window > Workspace > *), read its
 * checkmark, invoke it, read the checkmark again (must flip), invoke
 * again to restore, and read once more (must return to the original).
 * A toggle is the safest mutating menu command available: bounded,
 * instantly reversible, and the checkmark is a first-party oracle.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/menu/invoke.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/menu-invoke-509.json
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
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
const distMenuDarwin = resolve(root, "dist", "menus", "darwin.js");
const distMenuHelpers = resolve(root, "dist", "platform", "darwin", "vendor", "menu-assets.js");

const api = await import(distIndex);
const { AfterEffects, windowServerCensus, execFileCensusRunner } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { MacMenuSurface } = await import(distMenuDarwin);
const { ensureDarwinMenuHelper } = await import(distMenuHelpers);

function fail(message) {
  console.error(`poc-menu-invoke: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    project: undefined,
    out: undefined,
    sessionRoot: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
    launchPollMs: 1_000,
    // Which app is active at press time: "ae" re-activates the target,
    // "finder" activates Finder so AE resigns active — the safety
    // question for the A-SAFETY class ruling is whether AXPress
    // dispatches without the target being frontmost.
    pressActivate: "ae",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--project") options.project = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--session-root") options.sessionRoot = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms") options.readinessTimeoutMs = Number(argv[++i]);
    else if (arg === "--launch-poll-ms") options.launchPollMs = Number(argv[++i]);
    else if (arg === "--press-activate") options.pressActivate = argv[++i];
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  if (!["ae", "finder"].includes(options.pressActivate)) {
    fail(`--press-activate must be ae|finder, got ${JSON.stringify(options.pressActivate)}`);
  }
  return options;
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escAS(s) {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * System Events `click` on the same title path — the delivery the
 * #509 channel PoC proved opens AE dialogs. Used only as a vehicle
 * comparison when menu-ax reports CLICKED but no effect is observed.
 */
function buildSystemEventsClickScript(pid, titles) {
  const lines = [
    "on run argv",
    `  set targetPid to ${pid}`,
    '  tell application "System Events"',
    "    set procs to (every application process whose unix id is targetPid)",
    '    if (count of procs) is 0 then return "MISSING"',
    "    set p to item 1 of procs",
    `    set cur to menu bar item "${escAS(titles[0])}" of menu bar 1 of p`,
  ];
  for (const title of titles.slice(1)) {
    // `ref` is an AppleScript keyword — the accumulator is `cur`.
    lines.push(`    set cur to menu item "${escAS(title)}" of menu 1 of cur`);
  }
  lines.push('    click cur', '    return "clicked"', "  end tell", "end run");
  return lines.join("\n");
}

/**
 * Press each level of the title path in turn (bar item → submenu →
 * leaf), giving menus time to enter tracking mode, then the leaf.
 */
function buildSystemEventsChainScript(pid, titles) {
  const lines = [
    "on run argv",
    `  set targetPid to ${pid}`,
    '  tell application "System Events"',
    "    set procs to (every application process whose unix id is targetPid)",
    '    if (count of procs) is 0 then return "MISSING"',
    "    set p to item 1 of procs",
    `    set cur to menu bar item "${escAS(titles[0])}" of menu bar 1 of p`,
    "    click cur",
    "    delay 0.4",
  ];
  for (const title of titles.slice(1, -1)) {
    lines.push(`    set cur to menu item "${escAS(title)}" of menu 1 of cur`);
    lines.push("    click cur");
    lines.push("    delay 0.4");
  }
  const leaf = titles[titles.length - 1];
  lines.push(`    set cur to menu item "${escAS(leaf)}" of menu 1 of cur`);
  lines.push("    click cur");
  lines.push('    return "clicked"', "  end tell", "end run");
  return lines.join("\n");
}

let scriptCounter = 0;
function writeScriptFile(source) {
  const dir = mkdtempSync(join(tmpdir(), "ae-a8n-menu-se-"));
  const path = join(dir, `click-${scriptCounter++}.scpt`);
  writeFileSync(path, source);
  return path;
}

/**
 * Every checkable leaf in the whole menu tree, as {menuPath, itemTitle,
 * titlePath, check}. AE's toggles live in nested submenus (Window >
 * Workspace > *, Composition > Preview > *), so the search is global.
 */
function allToggleCandidates(snapshot) {
  const out = [];
  const walkNodes = (nodes, menuPath) => {
    for (const node of nodes ?? []) {
      if (node.kind === "submenu") {
        walkNodes(node.children, [...menuPath, node.title]);
      } else if (
        node.kind === "item" &&
        (node.check === "checked" || node.check === "unchecked") &&
        typeof node.title === "string" &&
        node.title.length > 0
      ) {
        out.push({
          menuPath,
          itemTitle: node.title,
          titlePath: [...menuPath, node.title],
          check: node.check,
        });
      }
    }
  };
  for (const bar of snapshot.menuBarItems ?? []) {
    walkNodes(bar.items, [bar.title]);
  }
  return out;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);

  const evidence = {
    schema: "a8n.poc-menu-invoke/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    pressActivate: options.pressActivate,
    steps: [],
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 600)}`);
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

  const transport = new api.ScriptInvocationTransport({ install });
  const launchOptions = {
    transport,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  };
  if (options.sessionRoot !== undefined) launchOptions.sessionRoot = options.sessionRoot;

  const appPath = install.executable.replace(/\/Contents\/MacOS\/.*/, "");
  const activateApp = () => {
    try {
      execFileSync("/usr/bin/osascript", ["-e", `tell application "${appPath}" to activate`], { timeout: 15_000 });
      return true;
    } catch { return false; }
  };
  const activateOther = () => {
    try {
      execFileSync("/usr/bin/osascript", ["-e", 'tell application "Finder" to activate'], { timeout: 15_000 });
      return true;
    } catch { return false; }
  };

  const t0 = Date.now();
  let launchSettled = false;
  const launchPromise = AfterEffects.launch(launchOptions).then(
    (v) => ({ ok: true, value: v }),
    (e) => ({ ok: false, error: e }),
  );
  launchPromise.then(() => { launchSettled = true; });
  const sampleDeadline = t0 + options.timeoutMs + 60_000;
  while (!launchSettled && Date.now() < sampleDeadline) {
    await Promise.race([launchPromise.then(() => {}), sleep(options.launchPollMs)]);
    if (launchSettled) break;
  }
  const launchOutcome = await launchPromise;
  if (!launchOutcome.ok) {
    evidence.outcome = "failed";
    evidence.reason = "AfterEffects.launch did not complete";
    evidence.launchError = String(launchOutcome.error?.message ?? launchOutcome.error).slice(0, 400);
    emit(evidence, outPath);
    return;
  }

  let ae = null;
  try {
    ae = launchOutcome.value;
    const target = ae.recoveryTarget();
    if (target === null) {
      evidence.outcome = "failed";
      evidence.reason = "recoveryTarget() is null";
      return;
    }
    step("launch", { pid: target.pid, sessionKind: target.session.kind });
    await sleep(5000);
    activateApp();
    await sleep(2000);

    if (options.project !== undefined) {
      await ae.openProject(resolve(options.project), { unsavedChanges: "discard" });
      step("open-project", { path: options.project });
    }
    await sleep(1500);

    // A comp gives the ExtendScript bridge a liveness oracle: a modal
    // dialog stalls comp.info() — the same signal the channel PoC used.
    const project = await ae.project();
    const comp = await project.createComp({
      name: `poc-menu-invoke-${Date.now().toString(36)}`,
      width: 320, height: 240, duration: 10, frameRate: 30,
    });
    step("create-comp", { name: comp?.name ?? null });
    const bridgeProbe = async (timeoutMs = 8_000) => {
      const started = Date.now();
      try {
        const p = comp.info();
        const timeout = sleep(timeoutMs).then(() => "timeout");
        const r = await Promise.race([
          p.then(() => "ok", (e) => `err:${String(e?.message ?? e).slice(0, 120)}`),
          timeout,
        ]);
        return { result: r, elapsedMs: Date.now() - started };
      } catch (error) {
        return { result: `throw:${String(error?.message ?? error).slice(0, 120)}`, elapsedMs: Date.now() - started };
      }
    };
    step("bridge-baseline", await bridgeProbe());

    const bar = ae.menuBar();
    const snapshot = await bar.list();
    step("menu-bar-list", {
      channel: snapshot.channel ?? null,
      menuBarItems: snapshot.menuBarItems?.length ?? null,
    });
    evidence.snapshotChannel = snapshot.channel ?? null;

    const candidates = allToggleCandidates(snapshot);
    step("toggle-candidates", {
      count: candidates.length,
      titles: candidates.slice(0, 10).map((c) => c.titlePath.join(" > ")),
    });
    if (candidates.length === 0) {
      evidence.outcome = "no-toggle-found";
      emit(evidence, outPath);
      return;
    }
    // Preference order isolates the depth question: a depth-2 leaf
    // (Window > <panel toggle>) first — if depth-3 submenu leaves are
    // the unreachable class, this still proves the vehicle; then the
    // comp-panel preview toggle, then workspace, then first found.
    const preferred =
      candidates.find((c) => c.menuPath.length === 1 && c.menuPath[0] === "ウィンドウ") ??
      candidates.find((c) => c.titlePath[0] === "コンポジション" && c.titlePath[1] === "プレビュー") ??
      candidates.find((c) => c.titlePath[0] === "ウィンドウ" && c.titlePath[1] === "ワークスペース") ??
      candidates[0];
    const locator = { menuPath: preferred.menuPath, itemTitle: preferred.itemTitle };
    step("chosen-toggle", { locator, initialCheck: preferred.check });

    // Resolution through the product observe path (ungated).
    const found = await bar.find(locator);
    step("find-resolved", {
      path: found.node?.path ?? null,
      titles: found.titles ?? null,
      shortcut: found.node?.shortcut ?? null,
    });

    const before = await bar.checkState(locator);
    step("checkstate-before", { check: before.check, markChar: before.markChar ?? null });

    // The mutation vehicle under test — surface-level, gate-free by
    // construction (the A-SAFETY gate lives one layer up in the
    // controller; this PoC measures the vehicle it would open).
    const menuAxPath = ensureDarwinMenuHelper();
    const stateRoot = mkdtempSync(join(tmpdir(), "ae-a8n-menu-invoke-"));
    const surface = new MacMenuSurface({
      session: target.session,
      pid: target.pid,
      allowConsoleSession: true,
      consoleUid: () => -1,
      stateRoot,
      ownerId: "poc-menu-invoke",
      ...(menuAxPath === null ? {} : { menuAxPath }),
    });
    step("surface", { menuAxPath: menuAxPath ?? "osascript-fallback" });

    const invokeArgs = { path: found.node.path, titles: found.titles };
    const t1 = Date.now();
    const verdict1 = surface.invokeMenuItem(invokeArgs);
    step("invoke-1", { verdict: verdict1, ms: Date.now() - t1 });
    await sleep(800);
    const after1 = await bar.checkState(locator);
    step("checkstate-after-1", { check: after1.check, markChar: after1.markChar ?? null });

    const t2 = Date.now();
    const verdict2 = surface.invokeMenuItem(invokeArgs);
    step("invoke-2-restore", { verdict: verdict2, ms: Date.now() - t2 });
    await sleep(800);
    const after2 = await bar.checkState(locator);
    step("checkstate-after-2", { check: after2.check, markChar: after2.markChar ?? null });

    const flipped = before.check !== after1.check;
    const restored = after2.check === before.check;
    evidence.result = {
      before: before.check,
      afterInvoke: after1.check,
      afterRestore: after2.check,
      flipped,
      restored,
      verdicts: [verdict1, verdict2],
    };

    // Vehicle isolation: if the AXPress verdicts were CLICKED but the
    // checkmark never moved, try the System Events `click` path on the
    // same locator — identical AXPress semantics, different delivery —
    // to separate "press didn't dispatch" from "this item doesn't
    // toggle its mark".
    if (!flipped) {
      const seScript = buildSystemEventsClickScript(target.pid, found.titles);
      const sePath = writeScriptFile(seScript);
      let seResult = "error";
      try {
        seResult = execFileSync("/usr/bin/osascript", [sePath], {
          timeout: 30_000,
          encoding: "utf8",
        }).trim();
      } catch (error) {
        seResult = `error: ${String(error?.message ?? error).slice(0, 200)}`;
      }
      step("system-events-click", { result: seResult });
      await sleep(800);
      const afterSe = await bar.checkState(locator);
      step("checkstate-after-se", { check: afterSe.check, markChar: afterSe.markChar ?? null });
      evidence.seComparison = {
        clickResult: seResult,
        checkAfter: afterSe.check,
        flippedBySystemEvents: afterSe.check !== before.check,
      };
      if (afterSe.check !== before.check) {
        // SE flipped it — restore via SE too, then re-verify.
        try {
          execFileSync("/usr/bin/osascript", [sePath], { timeout: 30_000 });
        } catch { /* best-effort restore */ }
        await sleep(800);
        const restoredSe = await bar.checkState(locator);
        step("checkstate-after-se-restore", { check: restoredSe.check });
        evidence.seComparison.restored = restoredSe.check === before.check;
      }

      // Deeper hypothesis: AE may only dispatch a nested item after its
      // ancestor menus have actually opened (menu-tracking mode). Press
      // each level in turn, then the leaf.
      const chainScript = buildSystemEventsChainScript(target.pid, found.titles);
      const chainPath = writeScriptFile(chainScript);
      let chainResult = "error";
      try {
        chainResult = execFileSync("/usr/bin/osascript", [chainPath], {
          timeout: 30_000,
          encoding: "utf8",
        }).trim();
      } catch (error) {
        chainResult = `error: ${String(error?.message ?? error).slice(0, 200)}`;
      }
      step("system-events-chain", { result: chainResult });
      await sleep(800);
      const afterChain = await bar.checkState(locator);
      step("checkstate-after-chain", { check: afterChain.check, markChar: afterChain.markChar ?? null });
      evidence.chainComparison = {
        clickResult: chainResult,
        checkAfter: afterChain.check,
        flippedByChain: afterChain.check !== before.check,
      };
      if (afterChain.check !== before.check) {
        try {
          execFileSync("/usr/bin/osascript", [chainPath], { timeout: 30_000 });
        } catch { /* best-effort restore */ }
        await sleep(800);
        const restoredChain = await bar.checkState(locator);
        step("checkstate-after-chain-restore", { check: restoredChain.check });
        evidence.chainComparison.restored = restoredChain.check === before.check;
      }
    }

    // --- Command-press probe: the decisive vehicle test. ---
    // Toggle checkmarks may not refresh while menus are closed (AppKit
    // caches mark state), so a mark-flip oracle can lie. A dialog-
    // opening command has an unambiguous oracle: the modal blocks the
    // ExtendScript bridge. 「別名で保存...」 under ファイル>別名で保存
    // opens Save As and mutates nothing.
    const saveAsLocator = { menuPath: ["ファイル", "別名で保存"], itemTitle: "別名で保存..." };
    try {
      const foundSaveAs = await bar.find(saveAsLocator);
      step("saveas-resolved", {
        path: foundSaveAs.node?.path ?? null,
        titles: foundSaveAs.titles ?? null,
        shortcut: foundSaveAs.node?.shortcut ?? null,
      });
      const preDialog = await bridgeProbe(5_000);
      step("bridge-pre-dialog", preDialog);

      // Census baseline: the Save As panel is a WindowServer window owned
      // by the AE pid. The bridge stall alone can miss a dialog that
      // opens late or does not block ExtendScript — a leftover instance
      // was once found with the dialog genuinely open after probes had
      // reported clean, so watch BOTH signals for a bounded window.
      const censusRunner = execFileCensusRunner();
      const censusForTarget = () => {
        const c = windowServerCensus(censusRunner);
        if (!c.available) return [];
        return c.windows.filter((w) => w.pid === target.pid && w.onScreen);
      };
      const baselineWindows = new Set(censusForTarget().map((w) => w.windowNumber));
      step("census-baseline", { windows: censusForTarget().length });

      // Re-activate immediately before the press: the ~60 s of menu
      // listing between launch-activate and here may have let the app
      // resign active, and menu dispatch could depend on it.
      // --press-activate finder deliberately makes AE INACTIVE instead —
      // the A-SAFETY question is whether AXPress needs the target
      // frontmost at all.
      const prePressActivate =
        options.pressActivate === "finder" ? activateOther() : activateApp();
      await sleep(800);
      step("pre-press-activate", { mode: options.pressActivate, ok: prePressActivate });

      const dialogT = Date.now();
      const dialogVerdict = surface.invokeMenuItem({
        path: foundSaveAs.node.path,
        titles: foundSaveAs.titles,
      });
      step("invoke-saveas", { verdict: dialogVerdict, ms: Date.now() - dialogT });

      // Poll both oracles for up to 20 s: a new on-screen window owned by
      // the pid (dialog/panel) and the bridge stall.
      let dialogOpened = false;
      let detectedBy = null;
      let detectedAtMs = null;
      let newWindows = [];
      const pollDeadline = Date.now() + 20_000;
      while (Date.now() < pollDeadline && !dialogOpened) {
        await sleep(700);
        const nowWindows = censusForTarget();
        newWindows = nowWindows.filter((w) => !baselineWindows.has(w.windowNumber));
        if (newWindows.length > 0) {
          dialogOpened = true;
          detectedBy = "census";
          detectedAtMs = Date.now() - dialogT;
          break;
        }
        const probe = await bridgeProbe(2_500);
        if (probe.result !== "ok") {
          dialogOpened = true;
          detectedBy = "bridge";
          detectedAtMs = Date.now() - dialogT;
          break;
        }
      }
      step("dialog-watch", {
        opened: dialogOpened,
        detectedBy,
        detectedAtMs,
        newWindows: newWindows.map((w) => ({ name: w.name, layer: w.layer, bounds: w.bounds })),
      });
      const duringDialog = dialogOpened
        ? { result: detectedBy === "bridge" ? "stalled" : "census-window" }
        : await bridgeProbe(3_000);
      step("bridge-during-dialog", duringDialog);
      // Dismiss with the proven SE Esc keystroke, then verify recovery.
      let dismissed = null;
      if (dialogOpened) {
        const escScript = writeScriptFile(
          [
            "tell application \"System Events\"",
            `  tell (first process whose unix id is ${target.pid})`,
            "    key code 53",
            "  end tell",
            "end tell",
          ].join("\n"),
        );
        try {
          execFileSync("/usr/bin/osascript", [escScript], { timeout: 15_000 });
          dismissed = true;
        } catch (error) {
          dismissed = `error: ${String(error?.message ?? error).slice(0, 200)}`;
        }
        step("dialog-dismiss", { result: dismissed });
        await sleep(1000);
      }
      const postDialog = await bridgeProbe(8_000);
      step("bridge-post-dialog", postDialog);
      evidence.commandPress = {
        verdict: dialogVerdict,
        dialogOpened,
        detectedBy,
        detectedAtMs,
        newWindows: newWindows.map((w) => ({ name: w.name, layer: w.layer })),
        dismissed,
        bridgeRecovered: postDialog.result === "ok",
        duringResult: duringDialog.result,
      };
      // The command press is the decisive oracle — the toggle mark-flip
      // is recorded but can lie (closed-menu mark caching), so outcome
      // follows the dialog signal alone.
      evidence.outcome =
        dialogVerdict === "clicked" && dialogOpened && postDialog.result === "ok"
          ? "pass"
          : "partial";
    } catch (error) {
      step("command-press-error", { message: String(error?.message ?? error).slice(0, 300) });
      evidence.commandPress = { error: String(error?.message ?? error).slice(0, 300) };
    }
  } catch (error) {
    evidence.outcome = "failed";
    evidence.reason = String(error?.message ?? error).slice(0, 500);
    step("error", { message: evidence.reason });
  } finally {
    if (ae !== null) {
      try {
        await ae.close({ timeoutMs: 30_000, unsavedChanges: "discard" });
        step("closed", {});
      } catch (closeError) {
        step("close-error", { message: String(closeError?.message ?? closeError).slice(0, 300) });
      }
    }
    emit(evidence, outPath);
  }
}

await main();
