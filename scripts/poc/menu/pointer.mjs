#!/usr/bin/env node
/**
 * Issue #509 real-host probe: can a pid-targeted POINTER press drive
 * AE's menu bar into tracking mode where AXPress could not?
 *
 * Background: `poc-menu-invoke` proved AXUIElementPerformAction (and
 * System Events `click`, same mechanism) returns success on AE 2027
 * menu items but dispatches nothing — menus likely need real tracking
 * mode. This PoC tests the ADR-0010-style channel: `input-mouse
 * to-pid` posts CGEvents into the target's own event queue at global
 * display coordinates — no cursor motion, no app activation.
 *
 * Sequence (all coordinates from live AX frames, never memory):
 *   1. menu-frame probe → ファイル menu bar item center
 *   2. to-pid click → File menu should open (tracking mode)
 *   3. menu-frame probe → 別名で保存 submenu item frame → to-pid click
 *   4. menu-frame probe → 別名で保存... leaf frame → to-pid click
 *   5. bridge oracle: comp.info() stall = Save As dialog opened
 *   6. SE Esc dismiss → bridge recovery check
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/menu/pointer.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/menu-pointer-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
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
const distInputHelpers = resolve(root, "dist", "platform", "darwin", "vendor", "input-assets.js");

const api = await import(distIndex);
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { runInSession } = await import(distMacSession);
const { ensureDarwinInputHelpers } = await import(distInputHelpers);

const FRAME_SWIFT = resolve(here, "..", "..", "isolated-session", "swift", "display", "menu-frame.swift");
const FRAME_HELPER = join(tmpdir(), "ae-a8n-menu-frame");

function fail(message) {
  console.error(`poc-menu-pointer: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined, project: undefined, out: undefined,
    sessionRoot: undefined, timeoutMs: 300_000, readinessTimeoutMs: 120_000,
    launchPollMs: 1_000,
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
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

function inScopeAEPids(install) {
  return psProcesses().filter((p) => p.executable === install.executable).map((p) => p.pid);
}
function emit(evidence, outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`evidence written: ${outPath}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Items print as `A>B>C|role|frame`; match on the last path segment. */
const leafName = (name) => name.split(">").pop();
const isSaveAsLeaf = (name) => {
  const leaf = leafName(name);
  return leaf === "別名で保存..." || leaf === "別名で保存…";
};

function ensureFrameHelper() {
  if (existsSync(FRAME_HELPER)) return FRAME_HELPER;
  execFileSync("swiftc", ["-O", FRAME_SWIFT, "-o", FRAME_HELPER], { timeout: 180_000 });
  return FRAME_HELPER;
}

/** menu-frame probe: bar list (no titles) or items under a title path. */
function frameProbe(pid, titles = []) {
  const out = execFileSync(FRAME_HELPER, [String(pid), ...titles], {
    timeout: 20_000, encoding: "utf8",
  });
  return out.split("\n").filter(Boolean).map((line) => {
    const [name, role, frame] = line.split("|");
    const [x, y, w, h] = (frame ?? "0,0,0,0").split(",").map(Number);
    return { name, role, x, y, w, h };
  });
}

/** Post a left click to the pid's event queue at global points. */
function clickAtPid(session, mouseHelper, pid, x, y) {
  const result = runInSession(session, mouseHelper, [
    "to-pid", String(pid), "click", "--x", String(Math.round(x)), "--y", String(Math.round(y)),
  ], { timeoutMs: 15_000 });
  return { status: result.status, stdout: result.stdout.slice(0, 300), stderr: result.stderr.slice(0, 300) };
}

function writeScriptFile(source) {
  const dir = mkdtempSync(join(tmpdir(), "ae-a8n-menu-esc-"));
  const path = join(dir, "esc.scpt");
  writeFileSync(path, source);
  return path;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-menu-pointer/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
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

    const project = await ae.project();
    const comp = await project.createComp({
      name: `poc-menu-ptr-${Date.now().toString(36)}`,
      width: 320, height: 240, duration: 10, frameRate: 30,
    });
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

    const frameHelper = ensureFrameHelper();
    const inputDir = ensureDarwinInputHelpers();
    const mouseHelper = inputDir === null ? null : join(inputDir, "input-mouse");
    step("helpers", { frameHelper, mouseHelper });
    if (mouseHelper === null) {
      evidence.outcome = "failed";
      evidence.reason = "input-mouse helper unavailable";
      emit(evidence, outPath);
      return;
    }

    const pid = target.pid;
    const session = target.session;

    // --- Stage 1: click the ファイル menu bar item. ---
    const bars = frameProbe(pid);
    step("menu-bar-frames", { count: bars.length, sample: bars.slice(0, 4) });
    const fileBar = bars.find((b) => b.name === "ファイル" || b.name === "File");
    if (fileBar === undefined || fileBar.w === 0) {
      evidence.outcome = "no-menubar-geometry";
      emit(evidence, outPath);
      return;
    }
    const fileCenter = { x: fileBar.x + fileBar.w / 2, y: fileBar.y + fileBar.h / 2 };
    step("click-menubar", { point: fileCenter, receipt: clickAtPid(session, mouseHelper, pid, fileCenter.x, fileCenter.y) });
    await sleep(700);

    // --- Stage 2: File menu open? list its items with frames. ---
    const fileItems = frameProbe(pid, ["ファイル"]);
    const saveAsParent = fileItems.find((i) => leafName(i.name) === "別名で保存" && i.role === "AXMenuItem");
    step("file-menu-items", { count: fileItems.length, saveAsParent: saveAsParent ?? null });
    evidence.fileMenuOpen = fileItems.length > 0 && fileItems.some((i) => i.w > 0);

    let leafClicked = false;
    if (saveAsParent !== undefined && saveAsParent.w > 0) {
      const parentCenter = { x: saveAsParent.x + saveAsParent.w / 2, y: saveAsParent.y + saveAsParent.h / 2 };
      step("click-submenu-parent", { point: parentCenter, receipt: clickAtPid(session, mouseHelper, pid, parentCenter.x, parentCenter.y) });
      await sleep(700);
      // Descend into the 別名で保存 submenu: titles = bar + intermediate
      // submenu titles + one trailing label (the resolver drops the last).
      const subItems = frameProbe(pid, ["ファイル", "別名で保存", "別名で保存…"]);
      const leaf = subItems.find((i) => isSaveAsLeaf(i.name) && i.w > 0);
      step("submenu-items", { count: subItems.length, leaf: leaf ?? null });
      if (leaf !== undefined && leaf.w > 0) {
        const leafCenter = { x: leaf.x + leaf.w / 2, y: leaf.y + leaf.h / 2 };
        step("click-leaf", { point: leafCenter, receipt: clickAtPid(session, mouseHelper, pid, leafCenter.x, leafCenter.y) });
        leafClicked = true;
      }
    }

    // --- Oracle: did the Save As dialog open (bridge stall)? ---
    await sleep(1200);
    const during = await bridgeProbe(9_000);
    step("bridge-during", during);
    const dialogOpened = during.result !== "ok";
    let dismissed = null;
    if (dialogOpened) {
      const escPath = writeScriptFile(
        [
          "tell application \"System Events\"",
          `  tell (first process whose unix id is ${pid})`,
          "    key code 53",
          "  end tell",
          "end tell",
        ].join("\n"),
      );
      try {
        execFileSync("/usr/bin/osascript", [escPath], { timeout: 15_000 });
        dismissed = true;
      } catch (error) {
        dismissed = `error: ${String(error?.message ?? error).slice(0, 200)}`;
      }
      step("dialog-dismiss", { result: dismissed });
      await sleep(1000);
    }
    const post = await bridgeProbe(8_000);
    step("bridge-post", post);

    evidence.result = {
      fileMenuOpen: evidence.fileMenuOpen ?? false,
      leafClicked,
      dialogOpened,
      dismissed,
      bridgeRecovered: post.result === "ok",
      duringResult: during.result,
    };
    evidence.outcome =
      evidence.fileMenuOpen === true && leafClicked && dialogOpened && post.result === "ok"
        ? "pass"
        : "partial";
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
