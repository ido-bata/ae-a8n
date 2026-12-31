#!/usr/bin/env node
/**
 * Disposable owner process for scripts/windows/jobholder.mjs (#730
 * qualification).
 *
 * Plays the role the product's transport plays for an owned instance —
 * launch, record the census-attributed proof, arm the detached watchdog —
 * then either exits immediately (`arm-exit`, proving owner-death reclaim)
 * or holds until the watchdog writes its result (`arm-hold`, proving the
 * deadline reclaim while the owner stays alive).
 *
 *   node scripts/windows/jobholder-owner.mjs arm-exit|arm-hold <channelDir> <installDir>
 *
 * Expects A8N_FIXTURE_MODE / A8N_FIXTURE_DIR in the environment; both flow
 * through the holder's environment block into the target unchanged.
 */

import { spawn } from "node:child_process";
import { existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

async function load(relativePath) {
  return import(pathToFileURL(join(PACKAGE_ROOT, relativePath)).href);
}

const [mode, channelDir, installDir] = process.argv.slice(2);
if (
  (mode !== "arm-exit" && mode !== "arm-hold") ||
  channelDir === undefined ||
  installDir === undefined
) {
  console.error("usage: jobholder-owner.mjs arm-exit|arm-hold <channelDir> <installDir>");
  process.exit(2);
}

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
  // win32 census is AfterFX-only: the owner pid is never in it, so the
  // product degrades owner identity to bare liveness (ownerStartedAt=0).
  ownerStartedAtMs: 0,
  platform: "win32",
  deadlineMs: mode === "arm-hold" ? 4_000 : 6 * 60 * 60 * 1000,
  ...(process.env.A8N_WD_DEBUG === "1"
    ? {
        // Diagnostic seam: keep the detached helper's stderr for postmortem.
        spawnWatchdog: (script, args) => {
          const err = openSync(join(channelDir, "watchdog-stderr.log"), "w");
          const child = spawn(process.execPath, [script, ...args], {
            detached: true,
            stdio: ["ignore", "ignore", err],
            windowsHide: true,
          });
          child.unref();
          return child;
        },
      }
    : {}),
});
const instance = await launchOwnedReceiverInstance({
  channelDir,
  installDir,
  platform: "win32",
});
recordOwnedReceiverProcess(channelDir, {
  pid: instance.pid,
  startedAt: instance.startedAt,
  executable: instance.executable,
  ...(instance.identity === undefined ? {} : { identity: instance.identity }),
});
process.stdout.write(`READY ${instance.pid} WD ${watchdog.pid ?? "none"}\n`);

if (mode === "arm-exit") {
  process.exit(0);
}
const resultFile = join(channelDir, "watchdog-result.json");
const deadline = Date.now() + 60_000;
while (Date.now() < deadline) {
  if (existsSync(resultFile)) break;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
}
process.exit(0);
