// Test fixture for WorkerObserveProbe (#687): a worker that answers
// canned snapshots and can block its own thread for `blockMs`, modelling
// the synchronous session commands the real observation stack runs.
//
// Generation control (#687 audit): `workerData.stateFile` names a file
// each worker increments on start. The first generation (`count === 1`)
// never answers and exits by itself after `selfExitMs`, modelling a
// wedged worker whose `exit` event arrives *after* the probe has already
// replaced it — the stale-event race the generation guard must refuse.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const blockMs = workerData?.blockMs ?? 0;
const snapshot = workerData?.snapshot ?? { ok: true, host: "none", windows: [] };
const selfExitMs = workerData?.selfExitMs ?? 0;
const stateFile = workerData?.stateFile ?? null;

let generation = 0;
if (typeof stateFile === "string" && stateFile.length > 0) {
  generation = existsSync(stateFile)
    ? Number.parseInt(readFileSync(stateFile, "utf8"), 10) + 1
    : 1;
  writeFileSync(stateFile, String(generation), "utf8");
}

if (generation === 1 && selfExitMs > 0) {
  // First generation: wedged — never answers an observe, exits late on
  // its own so the parent's `exit` listener fires after a replacement
  // worker may already be running.
  setTimeout(() => process.exit(0), selfExitMs);
} else {
  parentPort.on("message", (message) => {
    if (message?.type !== "observe") {
      return;
    }
    if (blockMs > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
    }
    parentPort.postMessage({ type: "snapshot", id: message.id, snapshot });
  });
}
