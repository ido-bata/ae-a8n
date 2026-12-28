// Test fixture for WorkerObserveProbe (#687): a worker that answers
// canned snapshots and can block its own thread for `blockMs`, modelling
// the synchronous session commands the real observation stack runs.
import { parentPort, workerData } from "node:worker_threads";

const blockMs = workerData?.blockMs ?? 0;
const snapshot = workerData?.snapshot ?? { ok: true, host: "none", windows: [] };

parentPort.on("message", (message) => {
  if (message?.type !== "observe") {
    return;
  }
  if (blockMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
  }
  parentPort.postMessage({ type: "snapshot", id: message.id, snapshot });
});
