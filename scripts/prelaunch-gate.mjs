#!/usr/bin/env node
/**
 * Pre-exec launch gate for ae-a8n debug-execution boundary (#20, debug-execution
 * hard-timeout contract — C01/C04).
 *
 * Loaded via `NODE_OPTIONS=--import` so it evaluates before the ae-test
 * entry point: no workload code runs until the worker has established
 * every pre-launch guarantee:
 *
 *   1. `AE_A8N_GATE_ARMED` — the armed marker the worker writes only
 *      after the independent watchdog is enforcing T/D. Its absence
 *      means the job must not start (worker died mid-launch, watchdog
 *      never armed, or admission was never completed).
 *   2. `AE_A8N_GATE_CGROUP_PROCS` (cgroup-v2 jobs only) — this pid must
 *      already appear in the job cgroup's cgroup.procs. Membership is
 *      kernel-enforced containment; the gate makes "no workload
 *      instruction executes before containment" true by construction.
 *
 * The gate is pure fs polling — it never forks, never spawns, and does
 * not extend any deadline. On timeout it exits non-zero so the watchdog
 * observes an honest residual-free exit rather than a hung launcher.
 *
 * Environment:
 *   AE_A8N_GATE_ARMED            absolute path of the armed marker
 *   AE_A8N_GATE_CGROUP_PROCS     optional cgroup.procs path to join-check
 *   AE_A8N_GATE_TIMEOUT_MS       optional wait budget (default 15000)
 *   AE_A8N_GATE_LOADED           optional path the gate touches once it
 *                                 is evaluating, so the worker can prove
 *                                 the gate actually engaged this process
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";

const POLL_MS = 25;
const DEFAULT_TIMEOUT_MS = 15_000;

const armedPath = process.env.AE_A8N_GATE_ARMED;
const cgroupProcsPath = process.env.AE_A8N_GATE_CGROUP_PROCS;
const timeoutMs = Number(process.env.AE_A8N_GATE_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);

if (armedPath === undefined || armedPath === "") {
  process.stderr.write("ae-a8n launch gate: AE_A8N_GATE_ARMED is not set; refusing to run\n");
  process.exit(3);
}

const loadedPath = process.env.AE_A8N_GATE_LOADED;
if (loadedPath !== undefined && loadedPath !== "") {
  try {
    writeFileSync(loadedPath, String(process.pid));
  } catch {
    // Marker is best-effort evidence; arming is the real gate.
  }
}

const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
const sleep = new Int32Array(new SharedArrayBuffer(4));

function cgroupMember() {
  if (cgroupProcsPath === undefined || cgroupProcsPath === "") {
    return true;
  }
  try {
    const contents = readFileSync(cgroupProcsPath, "utf8");
    return contents
      .split("\n")
      .some((line) => Number(line.trim()) === process.pid);
  } catch {
    return false;
  }
}

for (;;) {
  if (existsSync(armedPath) && cgroupMember()) {
    // Release: fall through so the ae-test entry point evaluates.
    break;
  }
  if (Date.now() >= deadline) {
    process.stderr.write(
      "ae-a8n launch gate: timed out waiting for launch arming" +
        (cgroupProcsPath === undefined ? "" : " and cgroup membership") +
        ` (${armedPath})\n`,
    );
    process.exit(3);
  }
  Atomics.wait(sleep, 0, 0, POLL_MS);
}
