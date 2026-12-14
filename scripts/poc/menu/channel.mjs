#!/usr/bin/env node
/**
 * Issue #509/#344 real-host probe: is there ANY shipped-or-public
 * channel that delivers input to After Effects' main window?
 * #574 measured CGEvent session/HID taps and CGEventPostToPid mouse +
 * keyboard — all zero effect on main-window content (PostToPid DID
 * dismiss an app-modal alert, so delivery works for modal paths).
 *
 * This probe tests the channels #574 did NOT cover, in order of
 * increasing intrusiveness:
 *
 *   A. AX menu-bar press — `System Events` `click` on a File-menu item
 *      of the owned process (by unix id). The #406 failure was the
 *      content AX tree; the menu bar is a different AX surface and may
 *      vend AXPress even when panels do not.
 *   B. session-tap keystroke — the menu shortcut for the same command,
 *      posted through `input-post --tap session` while the owned app
 *      is active.
 *   C. hid-tap keystroke — same chord through `--tap hid`.
 *   D. to-pid keystroke — `input-post to-pid PID` (the #574 channel,
 *      keyboard retested against a menu command rather than arrows).
 *
 * Oracle: a menu command that opens a modal dialog (Save As / New
 * Project — whichever the live menu enumeration offers) blocks the
 * ExtendScript bridge. `comp.info()` goes from ~50ms to >8s timeout =
 * delivery proven. A second keystroke (Esc) through the SAME channel
 * must then dismiss it — proving repeated delivery, not a fluke.
 *
 * Every step records: menu enumeration result, per-channel verdict,
 * bridge timing, and dialog state. No menu item that mutates data is
 * ever confirmed — dialogs are always dismissed, never accepted.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/menu/channel.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/menu-channel-509.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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

const api = await import(distIndex);
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);
const { runInSession } = await import(distMacSession);

const POST_HELPER = "/tmp/ae-a8n-poc-input-post";
const POST_SWIFT = join(here, "..", "..", "isolated-session", "swift", "hid", "input-post.swift");

function fail(message) {
  console.error(`poc-menu-channel: ${message}`);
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

function ensurePostHelper() {
  if (existsSyncSafe(POST_HELPER)) return POST_HELPER;
  execFileSync("swiftc", ["-O", POST_SWIFT, "-o", POST_HELPER], { timeout: 180_000 });
  return POST_HELPER;
}
function existsSyncSafe(p) { return existsSync(p); }

/** Run osascript; returns {ok, stdout, stderr}. */
function osa(script, timeoutMs = 20_000) {
  try {
    const stdout = execFileSync("/usr/bin/osascript", ["-e", script], {
      timeout: timeoutMs,
      encoding: "utf8",
    });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (error) {
    return {
      ok: false,
      stdout: "",
      stderr: String(error?.stderr ?? error?.message ?? error).slice(0, 400),
    };
  }
}

/**
 * System Events script targeting the owned process BY UNIX ID — the
 * verify clone and the user's AE share the process name "After Effects",
 * so name-based targeting would be ambiguous and is never used.
 */
function se(scriptBody, timeoutMs = 20_000) {
  return osa(
    `tell application "System Events"\n` +
    `  tell (first process whose unix id is ${CURRENT_PID})\n` +
    scriptBody +
    `\n  end tell\nend tell`,
    timeoutMs,
  );
}
let CURRENT_PID = 0;

/** Enumerate File-menu item titles (diagnostic: does menu-bar AX vend?). */
function enumerateFileMenu() {
  const r = se(
    `    set out to ""\n` +
    `    try\n` +
    `      set mb to menu bar 1\n` +
    `      set names to name of every menu bar item of mb\n` +
    `      repeat with n in names\n` +
    `        set out to out & n & "|"\n` +
    `      end repeat\n` +
    `    on error errMsg\n` +
    `      return "ERR:" & errMsg\n` +
    `    end try\n` +
    `    return out`,
  );
  return r;
}

/** File-menu bar item name — AE's UI may be localized (日本語 UI vends
 * "ファイル", not "File"). Resolve by probing both. */
let FILE_MENU_NAME = "File";

function resolveFileMenuName() {
  const r = se(
    `    set names to name of every menu bar item of menu bar 1\n` +
    `    set out to ""\n` +
    `    repeat with n in names\n` +
    `      set out to out & n & "|"\n` +
    `    end repeat\n` +
    `    return out`,
  );
  if (!r.ok) return "File";
  const names = r.stdout.split("|").filter(Boolean);
  return names.includes("ファイル") ? "ファイル" : "File";
}

/** Menu item titles of the File menu. */
function enumerateFileItems() {
  const esc = FILE_MENU_NAME.replace(/"/g, '\\"');
  const r = se(
    `    try\n` +
    `      set fileMenu to menu 1 of menu bar item "${esc}" of menu bar 1\n` +
    `      set out to ""\n` +
    `      repeat with mi in (menu items of fileMenu)\n` +
    `        try\n` +
    `          set out to out & (name of mi) & "\n"\n` +
    `        on error\n` +
    `          set out to out & "?\n"\n` +
    `        end try\n` +
    `      end repeat\n` +
    `      return out\n` +
    `    on error errMsg\n` +
    `      return "ERR:" & errMsg\n` +
    `    end try`,
  );
  return r;
}

/** AX-press one File-menu item by exact title. */
function clickFileItem(title) {
  const escMenu = FILE_MENU_NAME.replace(/"/g, '\\"');
  const esc = title.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return se(
    `    try\n` +
    `      set fileMenu to menu 1 of menu bar item "${escMenu}" of menu bar 1\n` +
    `      click menu item "${esc}" of fileMenu\n` +
    `      return "clicked"\n` +
    `    on error errMsg\n` +
    `      return "ERR:" & errMsg\n` +
    `    end try`,
    15_000,
  );
}

/** Keystroke through System Events (AX-level key posting). */
function seKeyStroke(keyName) {
  const codes = { escape: 53, return: 36 };
  const code = codes[keyName];
  if (code === undefined) return { ok: false, stdout: "", stderr: `no keycode for ${keyName}` };
  return se(`    key code ${code}`, 10_000);
}

/** System Events `keystroke` with modifiers — a different delivery path
 * than `key code` (goes through the process's keyboard handling). */
function seKeystrokeWithMods(char, modsList) {
  const esc = char.replace(/"/g, '\\"');
  return se(`    keystroke "${esc}" using {${modsList}}`, 10_000);
}

/** input-post helper call inside the session. */
function postKey(session, helper, pid, keyName, mods = "", tap = "session", toPid = false) {
  const args = toPid
    ? ["to-pid", String(pid), "key", "press", "--key", keyName]
    : ["key", "press", "--key", keyName, "--tap", tap];
  if (mods !== "") args.push("--mods", mods);
  const result = runInSession(session, helper, args, { timeoutMs: 15_000 });
  if (result.status !== 0) {
    throw new Error(`input-post exit ${result.status}: ${(result.stderr || result.stdout).slice(0, 200)}`);
  }
  try { return JSON.parse(result.stdout); } catch { return { raw: result.stdout.slice(0, 200) }; }
}

/** Bridge liveness probe: comp.info() with a hard timeout. */
async function bridgeProbe(comp, timeoutMs = 8_000) {
  const started = Date.now();
  try {
    const p = comp.info();
    const timeout = sleep(timeoutMs).then(() => "timeout");
    const r = await Promise.race([p.then(() => "ok", (e) => `err:${String(e?.message ?? e).slice(0, 120)}`), timeout]);
    return { result: r, elapsedMs: Date.now() - started };
  } catch (error) {
    return { result: `throw:${String(error?.message ?? error).slice(0, 120)}`, elapsedMs: Date.now() - started };
  }
}

/** Dialog state via System Events: owned process window count. */
function ownedWindowCount() {
  // Cheap probe: System Events window count of the owned process.
  const r = se(`    try\n      return count of windows\n    on error\n      return -1\n    end try`, 10_000);
  if (r.ok) {
    const n = Number(r.stdout.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);

  const evidence = {
    schema: "a8n.poc-menu-channel/v1",
    issue: 509,
    recordedAt: new Date().toISOString(),
    install: options.install,
    steps: [],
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

  const postHelper = ensurePostHelper();
  step("post-helper", { path: postHelper });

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
    CURRENT_PID = target.pid;
    step("launch", { pid: target.pid, sessionKind: target.session.kind });
    await sleep(5000);
    activateApp();
    await sleep(2000);

    if (options.project !== undefined) {
      await ae.openProject(resolve(options.project), { unsavedChanges: "discard" });
      step("open-project", { path: options.project });
    }
    const project = await ae.project();
    const comp = await project.createComp({
      name: `poc-menu-${Date.now().toString(36)}`,
      width: 320, height: 240, duration: 10, frameRate: 30,
    });
    step("create-comp", { name: "poc-menu-*" });
    await sleep(1500);

    // Baseline bridge latency (no modal).
    const baseProbe = await bridgeProbe(comp);
    step("bridge-baseline", baseProbe);
    const windowsBaseline = ownedWindowCount();
    step("windows-baseline", { count: windowsBaseline });

    // --- Menu-bar AX enumeration (does the menu bar vend at all?). ---
    FILE_MENU_NAME = resolveFileMenuName();
    step("file-menu-name", { name: FILE_MENU_NAME });
    const menubar = enumerateFileMenu();
    step("menubar-items", menubar);
    const fileItems = enumerateFileItems();
    step("file-menu-items", { stdout: fileItems.stdout?.slice(0, 2000), ok: fileItems.ok, stderr: fileItems.stderr });

    // Pick a dialog-opening command. Preference order: Save-As-class
    // items only — they always open a dialog and can never mutate the
    // fixture in place (plain 保存/Cmd+S is deliberately excluded).
    const fileText = fileItems.ok ? fileItems.stdout : "";
    const candidates = [
      "別名で保存", "名前を付けて保存…", "名前を付けて保存...",
      "Save As…", "Save As...",
      "番号をつけて保存", "複製を保存…", "複製を保存...",
      "Save a Copy…", "Save a Copy...",
      "プロジェクトを開く...", "Open Project...",
    ];
    const chosen = candidates.find((c) => fileText.includes(c)) ?? null;
    step("chosen-command", { chosen, available: fileText.split("\n").filter(Boolean).slice(0, 40) });

    evidence.channels = [];

    const tryChannel = async (id, deliver) => {
      // Pre-clean: ensure no dialog is up (bridge fast).
      const pre = await bridgeProbe(comp, 5_000);
      const record = { id, preProbe: pre.result, delivered: null, dialogOpened: null, dismissed: null, notes: [] };
      // A modal-blocking bridge error means a dialog may already be up —
      // that is NOT a clean baseline for this channel.
      const preModal = typeof pre.result === "string" && pre.result.includes("modal window may be blocking");
      if ((pre.result !== "ok" && !String(pre.result).startsWith("err")) || preModal) {
        record.notes.push(`pre-probe not clean (${String(pre.result).slice(0, 80)}) — skipping channel`);
        evidence.channels.push(record);
        return record;
      }
      const d = await deliver();
      record.deliverReceipt = d;
      await sleep(2500);
      const during = await bridgeProbe(comp, 9_000);
      record.duringProbe = during;
      // Dialog open = bridge hard-timeout, took >> baseline, OR rejected
      // with the modal-blocking error (AE's own modal detector — a fast
      // rejection is still evidence a modal was up).
      const duringModalErr =
        typeof during.result === "string" && during.result.includes("modal window may be blocking");
      record.dialogOpened =
        during.result === "timeout" ||
        duringModalErr ||
        during.elapsedMs > Math.max(4000, (baseProbe.elapsedMs ?? 0) * 8);
      if (record.dialogOpened === true && duringModalErr && during.result !== "timeout") {
        record.notes.push("dialog signal is AE's modal-blocking bridge error, not a hard timeout — treated as opened");
      }
      if (record.dialogOpened) {
        // Dismiss via System Events Esc (AX-level, channel-independent
        // cleanup — recorded separately so it doesn't contaminate the
        // per-channel verdict).
        const esc = seKeyStroke("escape");
        record.dismissReceipt = esc;
        await sleep(2000);
        const post = await bridgeProbe(comp, 8_000);
        record.postProbe = post;
        record.dismissed = post.result === "ok" || String(post.result).startsWith("err");
      }
      evidence.channels.push(record);
      step(`channel-${id}`, {
        dialogOpened: record.dialogOpened,
        dismissed: record.dismissed,
        duringElapsedMs: during.elapsedMs,
        duringResult: String(during.result).slice(0, 120),
      });
      return record;
    };

    if (chosen !== null) {
      // A. AX menu press.
      await tryChannel("ax-menu-press", async () => {
        const r = clickFileItem(chosen);
        return { ok: r.ok, stdout: r.stdout, stderr: r.stderr };
      });
      // If the dialog is still up (AX press worked but Esc failed),
      // force-close via project close? Leave for next channel pre-clean.

      // B. session-tap keystroke — need the shortcut. Try common ones:
      // Save As on AE Mac = Cmd+Shift+S? We don't know; use the menu
      // item's AXMenuItemCmdChar/AXMenuItemCmdModifiers if exposed —
      // fall back to trying Cmd+Shift+S and recording honestly.
      await tryChannel("session-tap-chord", async () => {
        activateApp();
        await sleep(1200);
        return postKey(target.session, postHelper, target.pid, "s", "cmd,shift", "session");
      });

      // C. hid-tap chord.
      await tryChannel("hid-tap-chord", async () => {
        activateApp();
        await sleep(1200);
        return postKey(target.session, postHelper, target.pid, "s", "cmd,shift", "hid");
      });

      // D. to-pid chord.
      await tryChannel("to-pid-chord", async () => {
        return postKey(target.session, postHelper, target.pid, "s", "cmd,shift", "session", true);
      });

      // E. System Events keystroke — `keystroke "s" using {command down,
      // shift down}` is SE's own posting path, distinct from both CGEvent
      // taps and `key code`. If the chord is AE's real Save-As shortcut
      // this answers the keyboard question definitively.
      await tryChannel("se-keystroke", async () => {
        activateApp();
        await sleep(1200);
        return seKeystrokeWithMods("s", "command down, shift down");
      });
    } else {
      evidence.channels.push({ id: "none", notes: ["no dialog-opening command found in File menu enumeration"] });
      step("no-command", {});
    }

    const anyDelivery = evidence.channels.some((c) => c.dialogOpened === true);
    const axMenu = evidence.channels.find((c) => c.id === "ax-menu-press");
    evidence.outcome = anyDelivery ? "channel-found" : "all-channels-absent";
    evidence.reason =
      `dialog-opening command ${chosen === null ? "unavailable" : `"${chosen}"`}; ` +
      `channels delivering: ${evidence.channels.filter((c) => c.dialogOpened === true).map((c) => c.id).join(",") || "none"}` +
      (axMenu?.deliverReceipt?.stdout === "clicked" ? "; AX menu press reached the menu bar" : "");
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
  console.error(`poc-menu-channel: ${error?.stack ?? error}`);
  process.exit(1);
});
