#!/usr/bin/env node
/**
 * Disposable owner process for scripts/windows/jobholder.mjs (#730
 * qualification).
 *
 * Plays the role the product's transport plays for an owned instance —
 * arm the detached watchdog, launch, and record the census-attributed proof —
 * then either exits immediately (`arm-exit`, proving owner-death reclaim)
 * or holds until the watchdog writes its result (`arm-hold`, proving the
 * deadline reclaim while the owner stays alive).
 *
 *   node scripts/windows/jobholder-owner.mjs arm-exit|arm-hold <channelDir> <installDir>
 *
 * Expects A8N_FIXTURE_MODE / A8N_FIXTURE_DIR in the environment; both flow
 * through the holder's environment block into the target unchanged.
 */

import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

async function load(relativePath) {
  return import(pathToFileURL(join(PACKAGE_ROOT, relativePath)).href);
}

const [mode, channelDir, installDir] = process.argv.slice(2);
const runDir = process.env.A8N_FIXTURE_DIR;
if (
  (mode !== "arm-exit" && mode !== "arm-hold") ||
  channelDir === undefined ||
  installDir === undefined ||
  runDir === undefined
) {
  console.error("usage: jobholder-owner.mjs arm-exit|arm-hold <channelDir> <installDir>");
  process.exit(2);
}
setTimeout(() => {
  console.error("fixture owner exceeded its deadline");
  process.exit(3);
}, 89_000).unref();

const { launchOwnedReceiverInstance } = await load(
  "dist/driver/receiver/instance.js",
);
const {
  recordOwnedReceiverProcess,
  startOwnedInstanceWatchdog,
} = await load("dist/driver/receiver/owned-watchdog.js");

// Arm the watchdog BEFORE the spawn, mirroring the transport: a caller
// that dies inside the spawn→attribute window still leaves a reclaimer.
const watchdog = startOwnedInstanceWatchdog({
  channelDir,
  ownerPid: process.pid,
  platform: "win32",
  deadlineMs: mode === "arm-hold" ? 15_000 : 60_000,
});
if (!watchdog.ready) throw new Error("watchdog readiness unavailable");
await watchdog.ready;
if (!watchdog.pid) throw new Error("watchdog did not start");
const instance = await launchOwnedReceiverInstance({
  channelDir,
  installDir,
  platform: "win32",
  watchdogPid: watchdog.pid,
});
recordOwnedReceiverProcess(channelDir, instance);
writeFileSync(join(runDir, `go-${instance.pid}`), "");
const treeDeadline = Date.now() + 30_000;
while (Date.now() < treeDeadline) {
  const names = readdirSync(runDir);
  if (names.some((name) => name.startsWith("child-")) &&
      names.some((name) => name.startsWith("grandchild-"))) break;
  await new Promise((resolve) => setTimeout(resolve, 250));
}
const names = readdirSync(runDir);
if (!names.some((name) => name.startsWith("child-")) ||
    !names.some((name) => name.startsWith("grandchild-"))) {
  throw new Error("fixture tree did not start");
}
await new Promise((resolve) => process.stdout.write(`READY ${instance.pid} WD ${watchdog.pid}\n`, resolve));

if (mode === "arm-exit") {
  process.exit(0);
}
const resultFile = join(channelDir, "watchdog-result.json");
const deadline = Date.now() + 60_000;
while (Date.now() < deadline) {
  if (existsSync(resultFile)) process.exit(0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
}
throw new Error("watchdog result timed out");
