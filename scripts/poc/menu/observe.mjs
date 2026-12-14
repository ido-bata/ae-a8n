#!/usr/bin/env node
/**
 * Issue #509/#360 real-host probe: does the PRODUCT menu-bar observe
 * surface (`ae.menuBar()` — src/menus/, #360) vend faithfully on real
 * After Effects 2027? The menu-invoke gate (`src/menus/gate.ts`) cites
 * two blockers; this PoC removes the second — "no real-host run has yet
 * proven After Effects menu AX fidelity" — by running the shipped
 * observe path (list / find / checkState) against an owned instance.
 *
 * What it records:
 *   - full menu-bar snapshot: menu bar item titles, per-item enabled /
 *     checked / mark / shortcut fields exactly as the AX attributes
 *     vend them (including whether AXMenuItemCmdChar/
 *     AXMenuItemCmdModifiers are readable at all);
 *   - `find()` resolution of a known item (「別名で保存」 in ファイル)
 *     including its shortcut string — settling the Cmd+Shift+S
 *     assumption the channel PoC had to make;
 *   - `checkState()` on a toggle-class item if one is discoverable;
 *   - honest per-field fidelity: which attributes vend, which read
 *     "unknown"/null.
 *
 * Observe-class only — nothing is invoked, nothing is pressed.
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/menu/observe.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --project /path/to/fixture.aep \
 *     --out docs/evidence/realhost-<date>/menu-observe-509.json
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");

const api = await import(distIndex);
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-menu-observe: ${message}`);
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);

  const evidence = {
    schema: "a8n.poc-menu-observe/v1",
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

    const bar = ae.menuBar();

    // --- list(): full snapshot. ---
    const snapshot = await bar.list();
    step("menu-bar-list", {
      menuBarItems: snapshot.menuBarItems?.length ?? null,
      truncated: snapshot.truncated ?? null,
      observedAt: snapshot.observedAt ?? null,
    });
    evidence.snapshot = snapshot;

    // Per-field fidelity census across every item.
    const items = [];
    const walk = (list, prefix) => {
      for (const it of list ?? []) {
        items.push({ ...it, titlePath: [...prefix, it.title] });
        if (it.children !== undefined && it.children.length > 0) {
          walk(it.children, [...prefix, it.title]);
        }
      }
    };
    for (const mbi of snapshot.menuBarItems ?? []) {
      walk(mbi.items, [mbi.title]);
    }
    const fieldStats = {};
    for (const key of ["enabled", "check", "markChar", "shortcut", "kind"]) {
      const vals = items.map((i) => i[key]);
      const known = vals.filter((v) => v !== null && v !== undefined && v !== "");
      fieldStats[key] = { populated: known.length, total: vals.length };
    }
    step("field-fidelity", { itemCount: items.length, fieldStats });
    evidence.fieldStats = fieldStats;

    // Shortcut readback on the known Save-As item — settles the chord
    // assumption from the channel PoC.
    const fileMenuTitle = (snapshot.menuBarItems ?? [])
      .map((m) => m.title)
      .find((t) => t === "ファイル" || t === "File") ?? null;
    step("file-menu-title", { title: fileMenuTitle });
    if (fileMenuTitle !== null) {
      try {
        // 「別名で保存」 is a submenu parent in AE 2027 (Save-As variants
        // live under it); the invocable leaf is 「別名で保存...」.
        const found = await bar.find({
          menuPath: [fileMenuTitle, "別名で保存"],
          itemTitle: "別名で保存...",
        });
        step("find-save-as", {
          resolved: true,
          title: found.node?.title ?? null,
          shortcut: found.node?.shortcut ?? null,
          enabled: found.node?.enabled ?? null,
          check: found.node?.check ?? null,
          titles: found.titles ?? null,
        });
        evidence.saveAs = {
          title: found.node?.title ?? null,
          shortcut: found.node?.shortcut ?? null,
          enabled: found.node?.enabled ?? null,
          check: found.node?.check ?? null,
          titles: found.titles ?? null,
        };
      } catch (error) {
        step("find-save-as-error", { error: String(error?.message ?? error).slice(0, 300) });
        evidence.saveAs = { error: String(error?.message ?? error).slice(0, 300) };
      }
    }

    // checkState on a toggle candidate if discoverable (View menu).
    const viewTitle = (snapshot.menuBarItems ?? [])
      .map((m) => m.title)
      .find((t) => t === "表示" || t === "View") ?? null;
    if (viewTitle !== null) {
      const viewItems = items.filter((i) => i.titlePath[0] === viewTitle && i.kind === "item");
      const toggle = viewItems.find((i) => i.check === "checked" || i.check === "unchecked") ?? viewItems[0];
      if (toggle !== undefined) {
        try {
          const check = await bar.checkState({
            menuPath: [viewTitle],
            itemTitle: toggle.title,
          });
          step("check-state", { item: toggle.title, check: check.check, markChar: check.markChar });
          evidence.checkState = { item: toggle.title, check: check.check, markChar: check.markChar };
        } catch (error) {
          step("check-state-error", { item: toggle.title, error: String(error?.message ?? error).slice(0, 200) });
        }
      }
    }

    // Fidelity verdict: enumerate what vendored vs what stayed unknown.
    const shortcutItems = items.filter((i) => typeof i.shortcut === "string" && i.shortcut !== "");
    evidence.fidelity = {
      menuBarItemCount: (snapshot.menuBarItems ?? []).length,
      totalItems: items.length,
      itemsWithShortcut: shortcutItems.length,
      sampleShortcuts: shortcutItems.slice(0, 15).map((i) => ({ path: i.titlePath.join(">"), shortcut: i.shortcut })),
      fieldStats,
    };
    evidence.outcome = "observed";
    evidence.reason =
      `menu-bar observe surface vendored on real AE 2027: ` +
      `${items.length} items across ${(snapshot.menuBarItems ?? []).length} menus; ` +
      `${shortcutItems.length} shortcut strings read back`;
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
  console.error(`poc-menu-observe: ${error?.stack ?? error}`);
  process.exit(1);
});
