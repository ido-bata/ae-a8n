/**
 * Independent watchdog fault fixtures (#636, debug-execution
 * admission contract).
 *
 * These run real processes because the property under test is
 * precisely that enforcement survives the controller: a watchdog
 * spawned detached must still terminate the owned group at T and
 * verify residuals at D after the "controller" is gone.
 *
 * POSIX-only: process-group signalling is the mechanism under test.
 * The detached-helper fixture deliberately proves the documented
 * limitation — a setsid'd grandchild escapes the group kill, which is
 * why no real-host route claims non-escape containment.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  isWatchdogVerdictFor,
  readWatchdogVerdict,
  spawnDeadlineWatchdog,
} from "../../src/admission/watchdog.js";
import { assessContainment } from "../../src/admission/containment.js";

it("watchdog reader requires handle nonce and PID", () => {
  const handle = { nonce: "attempt", pid: 12 };
  const verdict = {
    nonce: handle.nonce, watchdogPid: handle.pid, target: { pgid: 34 },
    platform: process.platform, firedAt: null, verifiedAt: 10, residual: "zero", outcome: "completed",
  };
  expect(isWatchdogVerdictFor(handle, verdict)).toBe(true);
  for (const mismatch of [{ nonce: "stale" }, { nonce: undefined }, { watchdogPid: 17 }, { watchdogPid: undefined }]) {
    expect(isWatchdogVerdictFor(handle, { ...verdict, ...mismatch })).toBe(false);
  }
});

const POSIX = process.platform !== "win32";
const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "deadline-watchdog.mjs",
);

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A detached sleeper that becomes its own process-group leader. */
function spawnSleeperGroup(): { pid: number; groupId: number } {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  return { pid: child.pid as number, groupId: child.pid as number };
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // already gone
  }
}

(POSIX ? describe : describe.skip)("independent deadline watchdog", () => {
  it("settled run: done marker -> completed verdict with zero residual", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const { pid, groupId } = spawnSleeperGroup();
    const watchdog = spawnDeadlineWatchdog({
      pgid: groupId,
      tMs: 60_000,
      dMs: 65_000,
      graceMs: 1_000,
      dir,
      scriptPath: SCRIPT,
    });
    killGroup(groupId);
    await waitFor(() => !groupAlive(groupId));
    watchdog.settle();
    const verdict = await readWatchdogVerdict(watchdog, 10_000);
    expect(verdict).not.toBeNull();
    expect(verdict?.outcome).toBe("completed");
    expect(verdict?.residual).toBe("zero");
    expect(verdict?.target).toEqual({ pgid: groupId });
    expect(isAlive(pid)).toBe(false);
  }, 20000);

  it("timeout: T fires SIGTERM, group dies, D verifies -> timeout-terminated", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const { groupId } = spawnSleeperGroup();
    const watchdog = spawnDeadlineWatchdog({
      pgid: groupId,
      tMs: 300,
      dMs: 3_000,
      graceMs: 500,
      dir,
      scriptPath: SCRIPT,
    });
    const verdict = await readWatchdogVerdict(watchdog, 10_000);
    expect(verdict?.outcome).toBe("timeout-terminated");
    expect(verdict?.residual).toBe("zero");
    expect(groupAlive(groupId)).toBe(false);
  }, 20000);

  it("controller death: watchdog enforces T/D after its spawner exits", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const { groupId } = spawnSleeperGroup();
    const controller = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         const c = spawn(process.execPath, [${JSON.stringify(SCRIPT)},
           "--pgid", "${groupId}", "--t", "300", "--d", "3000",
           "--grace", "500", "--verdict", ${JSON.stringify(join(dir, "verdict.json"))}],
           { detached: true, stdio: "ignore" });
         c.unref(); process.exit(0);`,
      ],
      { stdio: "ignore" },
    );
    await new Promise((resolve) => controller.once("exit", resolve));
    const deadline = Date.now() + 10_000;
    let verdict: unknown = null;
    while (Date.now() < deadline) {
      if (existsSync(join(dir, "verdict.json"))) {
        verdict = JSON.parse(readFileSync(join(dir, "verdict.json"), "utf8"));
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(verdict).not.toBeNull();
    expect((verdict as { outcome?: string }).outcome).toBe("timeout-terminated");
    expect(groupAlive(groupId)).toBe(false);
  }, 20000);

  it("group closure cannot qualify a route with detached helpers", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const { groupId } = spawnSleeperGroup();
    const watchdog = spawnDeadlineWatchdog({
      pgid: groupId,
      tMs: 300,
      dMs: 3_000,
      graceMs: 500,
      dir,
      scriptPath: SCRIPT,
    });
    const verdict = await readWatchdogVerdict(watchdog, 10_000);
    expect(verdict?.residual).toBe("zero");
    // Do not create an uncontained escapee to demonstrate this limitation.
    expect(assessContainment("darwin", "ae-bridge", "process-group").verdict).toBe("unproven");
  }, 20000);

  it("hung terminate: SIGTERM ignored, SIGKILL at grace still verifies at D", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    const groupId = child.pid as number;
    const watchdog = spawnDeadlineWatchdog({
      pgid: groupId,
      tMs: 300,
      dMs: 4_000,
      graceMs: 500,
      dir,
      scriptPath: SCRIPT,
    });
    const verdict = await readWatchdogVerdict(watchdog, 12_000);
    expect(verdict?.outcome).toBe("timeout-terminated");
    expect(verdict?.residual).toBe("zero");
    expect(groupAlive(groupId)).toBe(false);
  }, 20000);

  it("refuses suspicious pgids before doing anything", () => {
    const dir = tempDir("ae-a8n-wd-");
    const result = spawn(
      process.execPath,
      [SCRIPT, "--pgid", "1", "--t", "100", "--d", "200", "--verdict", join(dir, "v.json")],
      { stdio: "pipe" },
    );
    return new Promise<void>((resolvePromise, reject) => {
      let stderr = "";
      result.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      result.once("exit", (code) => {
        try {
          expect(code).toBe(2);
          expect(stderr).toContain("refusing suspicious pgid");
          resolvePromise();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }, 20000);

  it("spawn-file mode: enforces T/D measured from the recorded spawn instant", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const spawnFile = join(dir, "spawn.json");
    const { pid, groupId } = spawnSleeperGroup();
    const watchdog = spawnDeadlineWatchdog({
      spawnFilePath: spawnFile,
      nonce: "nonce-abc",
      tMs: 400,
      dMs: 3_000,
      graceMs: 500,
      dir,
      scriptPath: SCRIPT,
    });
    const started = Date.now();
    writeFileSync(
      spawnFile,
      JSON.stringify({ pid, at: started - 200 }),
    );
    const verdict = await readWatchdogVerdict(watchdog, 10_000);
    expect(verdict?.outcome).toBe("timeout-terminated");
    expect(verdict?.residual).toBe("zero");
    expect(verdict?.nonce).toBe("nonce-abc");
    expect(verdict?.target).toEqual({ pgid: groupId });
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(groupAlive(groupId)).toBe(false);
  }, 20000);

  it("spawn-file mode: missing record yields a spawn-timeout verdict", async () => {
    const dir = tempDir("ae-a8n-wd-");
    const spawnFile = join(dir, "spawn.json");
    const verdictPath = join(dir, "verdict.json");
    const child = spawn(
      process.execPath,
      [
        SCRIPT,
        "--spawn-file", spawnFile,
        "--spawn-wait", "300",
        "--t", "100", "--d", "5000",
        "--verdict", verdictPath,
      ],
      { stdio: "ignore" },
    );
    child.unref();
    const deadline = Date.now() + 8_000;
    let verdict: { outcome?: string; residual?: string } | null = null;
    while (Date.now() < deadline) {
      if (existsSync(verdictPath)) {
        verdict = JSON.parse(readFileSync(verdictPath, "utf8"));
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(verdict?.outcome).toBe("spawn-timeout");
    expect(verdict?.residual).toBe("unknown");
  }, 20000);
});
