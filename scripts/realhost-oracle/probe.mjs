/**
 * U4 independent oracle — project-state probe for real After Effects.
 *
 * Reads `app.project` through a script evaluated by a `DoScriptFile`
 * Apple Event that is NOT the session bridge: no inbox/outbox request
 * files, no dispatcher, no request ids, no result envelopes. The probe
 * writes its own observation to an oracle-private path; the bridge
 * session cannot see or forge that write.
 *
 * Residual caveat, stated for the evidence record: on the
 * script-invocation transport the send path itself is also an Apple
 * Event (`DoScriptFile`), so this probe shares the Apple Event family
 * with the bridge. What it does not share is the bridge protocol —
 * request identity, queueing, result files and the in-AE dispatcher.
 * On the in-AE-dispatcher transport the probe is fully independent of
 * the send path.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { assertOracleAdmission, assertOracleQualification } from "./admission.mjs";

/**
 * The AppleScript wrapper, mirroring `MAC_DO_SCRIPT_FILE` in
 * `src/driver/script-invocation.ts` (the sdef codes `miscfile` are AE's
 * declared `DoScriptFile`). Duplicated here because scripts/ cannot
 * import TypeScript sources; if the driver changes its invocation the
 * two must be reconciled.
 */
const MAC_DO_SCRIPT_FILE = [
  "on run argv",
  "  with timeout of 600 seconds",
  "    tell application (item 1 of argv)",
  "      «event miscfile» (item 2 of argv)",
  "    end tell",
  "  end timeout",
  "end run",
];

/**
 * ExtendScript (ES3) probe body. `__ORACLE_OUT__` is replaced with the
 * observation path before the file is written. Records every top-level
 * project item with the attributes a comp diff needs; `capturedAtMs` is
 * the AE host clock, `receivedAtMs` is stamped by Node on file read.
 */
const PROBE_JSX = `// ae-a8n U4 oracle probe — generated, do not edit.
var OUT_PATH = "__ORACLE_OUT__";
function jesc(s) {
  var r = "";
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === "\\\\" || c === "\\"") { r += "\\\\" + c; }
    else if (c === "\\n") { r += "\\\\n"; }
    else if (c === "\\r") { r += "\\\\r"; }
    else if (c === "\\t") { r += "\\\\t"; }
    else { r += c; }
  }
  return r;
}
var items = [];
var p = app.project;
for (var i = 1; i <= p.numItems; i++) {
  var it = p.item(i);
  var rec = "{\\"i\\":" + i + ",\\"n\\":\\"" + jesc(String(it.name)) +
    "\\",\\"t\\":\\"" + jesc(String(it.typeName)) + "\\"";
  try {
    // typeName is localized ("コンポジション" on a Japanese AE), so the
    // canonical item class travels separately: k is "comp" only for a
    // real CompItem, never inferred from the display string.
    if (it instanceof CompItem) { rec += ",\\"k\\":\\"comp\\""; }
    if (it.width !== undefined) { rec += ",\\"w\\":" + it.width; }
    if (it.height !== undefined) { rec += ",\\"h\\":" + it.height; }
    if (it.duration !== undefined) { rec += ",\\"d\\":" + it.duration; }
    if (it.frameRate !== undefined) { rec += ",\\"fps\\":" + it.frameRate; }
  } catch (e) {}
  rec += "}";
  items.push(rec);
}
var json = "{\\"capturedAtMs\\":" + new Date().getTime() +
  ",\\"numItems\\":" + p.numItems +
  ",\\"file\\":\\"" + jesc(p.file === null ? "" : String(p.file.fsName)) +
  "\\",\\"items\\":[" + items.join(",") + "]}";
var f = new File(OUT_PATH);
f.open("w");
f.write(json);
f.close();
`;

/**
 * The generated probe source for a given observation path. Exported so
 * tests can assert the escaping contract without a host.
 */
export function renderProbeJsx(outPath) {
  return PROBE_JSX.replace("__ORACLE_OUT__", outPath.replace(/\\/g, "/"));
}

/**
 * Runs one probe against the After Effects app at `appPath` (the .app
 * bundle path, not the executable) and returns the parsed snapshot:
 * `{ capturedAtMs, receivedAtMs, numItems, file, items: [...] }`.
 *
 * `workDir` receives the generated `probe-<nonce>.jsx` and the
 * `probe-<nonce>.json` the script writes. Throws on osascript failure
 * (including -1743 automation denial) or when no observation lands
 * within `timeoutMs`.
 *
 * Admission (#682 O-b): the probe refuses BEFORE writing the script or
 * spawning osascript unless `appPath` is listed in
 * `AE_A8N_ORACLE_ADMIT` AND the `realhost-oracle-u4` route is qualified
 * — the env listing selects the target but cannot qualify the run.
 * `env` is injectable for tests; production callers leave it unset.
 */
export async function runProbe({ appPath, workDir, timeoutMs = 60_000, deadline, env }) {
  const cutoff = Math.min(deadline ?? Infinity, performance.now() + timeoutMs);
  if (typeof appPath !== "string" || appPath.length === 0) {
    throw new Error("runProbe: appPath is required");
  }
  assertOracleAdmission({ appPath, env: env ?? process.env });
  await assertOracleQualification();
  const nonce = randomUUID();
  const jsxPath = join(workDir, `probe-${nonce}.jsx`);
  const outPath = join(workDir, `probe-${nonce}.json`);
  writeFileSync(jsxPath, renderProbeJsx(outPath));

  const args = [
    ...MAC_DO_SCRIPT_FILE.flatMap((line) => ["-e", line]),
    appPath,
    jsxPath,
  ];
  if (!(performance.now() < cutoff)) throw new Error("oracle probe expired before dispatch");
  const child = spawn("osascript", args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, timedOut: true });
    }, Math.max(0, cutoff - performance.now()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, error });
    });
  });
  if (exit.error !== undefined) {
    throw exit.error;
  }
  if (exit.timedOut === true || exit.code !== 0) {
    throw new Error(
      `oracle probe failed: osascript ${exit.timedOut === true ? "timed out" : `exited ${exit.code}`}` +
        (stderr.length > 0 ? `: ${stderr.trim()}` : ""),
    );
  }

  const readUntil = Math.min(cutoff, performance.now() + 10_000);
  while (performance.now() < readUntil) {
    if (existsSync(outPath)) {
      try {
        const snapshot = JSON.parse(readFileSync(outPath, "utf8"));
        if (performance.now() < readUntil) return { ...snapshot, receivedAtMs: Date.now() };
      } catch {
        // partial write — the host publishes directly, so retry briefly
      }
    }
    const remaining = readUntil - performance.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  }
  throw new Error(`oracle probe produced no timely observation at ${outPath}`);
}
