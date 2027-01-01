/**
 * Observation worker entry point (#687).
 *
 * This module is not a library API — it is the worker image
 * `WorkerObserveProbe` spawns. It exists because the macOS observation
 * stack is synchronous end to end: `MacGuiProbe.observe()` runs
 * `window-ops state --deep`, an AppleScript fallback and a WindowServer
 * census through `execFileSync`-shaped session commands, and a busy or
 * AX-unserviceable host stretches one observation to tens of seconds.
 * Run on the driver's event loop that block starves every deadline the
 * loop owes — measured on the U4 run: a 3000 ms call budget returned at
 * 20455 ms because one monitor tick's observation held the loop past the
 * host's own completion.
 *
 * Inside this worker the same synchronous commands block only the
 * worker's own loop; the driver's deadlines, abort signals and result
 * polling keep their cadence. The observation contract is unchanged —
 * the same `MacGuiRecovery`/`MacGuiProbe` pair the in-process monitor
 * built, constructed from serializable worker data.
 *
 * Observation only. The worker holds no mutation path: it builds the
 * same read-only recovery instance the detached supervisor uses
 * (`allowConsoleSession`, bounded session commands, census pid
 * re-verification) and never presses anything.
 */

import { parentPort, workerData } from "node:worker_threads";

import {
  boundedObservationRunSession,
  MacGuiRecovery,
} from "../../driver/recover/gui-recovery.js";
import { censusPidVerifier } from "../../driver/runtime/supervision-session.js";
import type { MacSession } from "../../driver/runtime/mac-session.js";
import { MacGuiProbe } from "../../platform/darwin/desktop/gui-probe.js";
import { ensureDarwinWindowOpsHelpersDir } from "../../platform/darwin/vendor/windowops-assets.js";
import type { ProbeSnapshot } from "./probe.js";

type ObserveWorkerData = {
  readonly pid: number;
  readonly session: MacSession;
  readonly windowOpsHelpersDir?: string | null;
};

const data = workerData as ObserveWorkerData;

const port = parentPort;
if (port === null) {
  // Not inside a worker: nothing to serve. Exit quietly rather than throw —
  // this module is only ever loaded as a worker image.
} else {
  const verifyPid = censusPidVerifier(data.session);
  const helpersDir = data.windowOpsHelpersDir ?? ensureDarwinWindowOpsHelpersDir();
  const recovery = new MacGuiRecovery({
    session: data.session,
    pid: data.pid,
    verifyProcess: verifyPid,
    // Observation only — same allowance as the in-process probe and the
    // detached supervisor: the console-session mutation guard must not
    // silence a read-only listing.
    allowConsoleSession: true,
    runSession: boundedObservationRunSession(),
    ...(helpersDir === null ? {} : { windowOpsHelpersDir: helpersDir }),
  });
  const probe = new MacGuiProbe(data.pid, {
    listWindows: () => recovery.listWindows(),
    pidAlive: () => verifyPid(data.pid),
  });

  port.on("message", (message: { type?: unknown; id?: unknown }) => {
    if (message?.type !== "observe" || typeof message.id !== "number") {
      return;
    }
    const id = message.id;
    void Promise.resolve()
      .then(() => probe.observe())
      .then(
        (snapshot) => {
          port.postMessage({ type: "snapshot", id, snapshot });
        },
        (error: unknown) => {
          const snapshot: ProbeSnapshot = {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          };
          port.postMessage({ type: "snapshot", id, snapshot });
        },
      );
  });
}
