/**
 * RC attempt-8 AX health gate (pre-scenario, unscored probe).
 *
 * Launches AE 2027 through the packed candidate, then checks whether the
 * host AX server vends windows for the spawned pid:
 *   - System Events `count windows of (process whose unix id is <pid>)`
 *   - CGWindowList on-screen census via harness/winlist.swift
 *   - the same System Events count for a set of known windowed apps
 *     (foreign, observation only)
 *
 * Result is written to <RC_DIR>/ax-gate.json and printed. The probe does
 * NOT ledger a scenario verdict — it is environment evidence. If the gate
 * fails, the run stops before burning scenario attempts.
 */
import { execFileSync } from "node:child_process";
import { AfterEffects } from "@ido-bata/ae-a8n";
import { AE_2027_INSTALL, RC_DIR, aeCensus, writeJson } from "./lib.mjs";
import { join } from "node:path";

const label = process.argv[2] ?? "ax-gate";
const sessionRoot = `/tmp/rc436r9-sessions/${label}`;
const WINLIST = "/tmp/rc436r9-winlist";
import { existsSync } from "node:fs";
if (!existsSync(WINLIST)) {
  execFileSync("swiftc", ["-O", join(RC_DIR, "harness", "winlist.swift"), "-o", WINLIST], { stdio: "pipe", timeout: 180000 });
}

function axWindowCountByPid(pid) {
  try {
    const out = execFileSync("osascript", [
      "-e",
      `tell application "System Events" to count windows of (first process whose unix id is ${pid})`,
    ], { encoding: "utf-8", timeout: 15000 });
    return { ok: true, count: Number(out.trim()) };
  } catch (e) {
    return { ok: false, error: String(e.message ?? e).slice(0, 300) };
  }
}

function axWindowCountByName(name) {
  try {
    const out = execFileSync("osascript", [
      "-e",
      `tell application "System Events" to count windows of (first process whose name is "${name}")`,
    ], { encoding: "utf-8", timeout: 15000 });
    return { ok: true, count: Number(out.trim()) };
  } catch (e) {
    return { ok: false, error: String(e.message ?? e).slice(0, 300) };
  }
}

function cgWindows(pid) {
  try {
    const out = execFileSync(WINLIST, [String(pid)], { encoding: "utf-8", timeout: 15000 });
    return JSON.parse(out);
  } catch (e) {
    return { error: String(e.message ?? e).slice(0, 300) };
  }
}

const FOREIGN_PROBES = ["Vivaldi", "Activity Monitor", "Finder", "TextEdit", "ghostty", "ChatGPT", "Discord", "Muse"];

const result = {
  at: new Date().toISOString(),
  foreignApps: {},
  ae: null,
};

for (const name of FOREIGN_PROBES) {
  result.foreignApps[name] = axWindowCountByName(name);
}

let ae = null;
try {
  ae = await AfterEffects.launch({
    sessionRoot,
    installDir: AE_2027_INSTALL,
    readinessTimeoutMs: 180000,
    timeoutMs: 60000,
    recoveryGraceMs: 90000,
  });
  const pid = ae.recoveryTarget?.()?.pid ?? null;
  // Give the project window a moment to vend.
  await new Promise((r) => setTimeout(r, 5000));
  result.ae = {
    pid,
    census: aeCensus(),
    axWindowsByPid: pid ? axWindowCountByPid(pid) : { ok: false, error: "no pid" },
    cgWindows: pid ? cgWindows(pid) : null,
    // Re-probe foreign apps while AE is up (same AX server moment).
    foreignAppsDuringAe: {},
  };
  for (const name of FOREIGN_PROBES) {
    result.ae.foreignAppsDuringAe[name] = axWindowCountByName(name);
  }
} catch (e) {
  result.ae = { launchError: String(e?.message ?? e).slice(0, 500) };
} finally {
  if (ae) {
    try { await ae.close({ unsavedChanges: "discard" }); } catch (e) {
      result.closeError = String(e?.message ?? e).slice(0, 300);
      try { await AfterEffects.terminate(ae, { permit: "terminate-owned-host" }); } catch {}
    }
  }
  result.postCensus = aeCensus();
}

const axAe = result.ae?.axWindowsByPid;
result.gate =
  axAe?.ok === true && axAe.count > 0
    ? "pass"
    : "fail";

writeJson(join(RC_DIR, `${label}.json`), result);
console.log(JSON.stringify(result, null, 2));
process.exit(result.gate === "pass" ? 0 : 1);
