/**
 * Windows Job Object watchdog contract (#636): argument/refusal paths
 * are exercised through pwsh where available (the C# P/Invoke only
 * resolves on Windows, but arg validation runs before any Win32 call).
 * `spawnJobObjectWatchdog`'s ready-marker contract is tested with a
 * short timeout — on non-Windows hosts the script cannot assign, so
 * `assigned` must resolve false rather than hang or pass silently.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { spawnJobObjectWatchdog } from "../../src/admission/jobwatchdog.js";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/job-watchdog.ps1", import.meta.url),
);

function pwshAvailable(): boolean {
  try {
    execFileSync("pwsh", ["-NoProfile", "-Command", "exit 0"], {
      timeout: 10_000,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

const hasPwsh = pwshAvailable();

function runPs1(args: readonly string[]): { status: number | null; stderr: string } {
  try {
    execFileSync("pwsh", ["-NoProfile", "-File", SCRIPT, ...args], {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stderr: "" };
  } catch (error) {
    const e = error as { status?: number | null; stderr?: string };
    return { status: e.status ?? null, stderr: e.stderr ?? "" };
  }
}

const BASE_ARGS = [
  "--spawn-file",
  "/tmp/spawn.json",
  "--name",
  "ae-a8n-test",
  "--t",
  "60000",
  "--d",
  "70000",
  "--verdict",
  "/tmp/v.json",
  "--done",
  "/tmp/done",
  "--ready",
  "/tmp/ready.json",
];

describe.skipIf(!hasPwsh)("job-watchdog.ps1 argument contract", () => {
  it("refuses T > D before any Win32 call", () => {
    const args = BASE_ARGS.map((a) => (a === "60000" ? "80000" : a));
    const result = runPs1(args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("T <= D");
  });

  it("refuses a missing spawn-file", () => {
    const args = BASE_ARGS.filter(
      (a, i) => a !== "--spawn-file" && BASE_ARGS[i - 1] !== "--spawn-file",
    );
    const result = runPs1(args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("spawn-file");
  });

  it("refuses an invalid job name", () => {
    const args = BASE_ARGS.map((a) =>
      a === "ae-a8n-test" ? "bad name!" : a,
    );
    const result = runPs1(args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--name");
  });

  it("refuses missing required arguments", () => {
    // Drop the trailing --ready <path> pair.
    const result = runPs1(BASE_ARGS.slice(0, -2));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--ready");
  });
});

describe("spawnJobObjectWatchdog", () => {
  it("resolves assigned=false when the watchdog cannot confirm (non-Windows)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ae-a8n-jw-"));
    const watchdog = spawnJobObjectWatchdog({
      spawnFilePath: join(dir, "worker-spawn.json"),
      name: "ae-a8n-test",
      tMs: 60_000,
      dMs: 70_000,
      dir,
      readyTimeoutMs: 5_000,
    });
    // On macOS pwsh the script reaches the Win32 call and dies without a
    // ready marker; on hosts without pwsh the spawn itself fails. Either
    // way assignment must be false — never a silent pass.
    await expect(watchdog.assigned).resolves.toBe(false);
    watchdog.child.kill("SIGKILL");
  }, 20_000);

  it("writes verdict/done/ready paths inside the job directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "ae-a8n-jw-"));
    const watchdog = spawnJobObjectWatchdog({
      spawnFilePath: join(dir, "worker-spawn.json"),
      name: "ae-a8n-paths",
      tMs: 60_000,
      dMs: 70_000,
      dir,
      readyTimeoutMs: 100,
    });
    expect(watchdog.verdictPath).toBe(join(dir, "watchdog-verdict.json"));
    expect(watchdog.donePath).toBe(join(dir, "watchdog-done"));
    expect(watchdog.readyPath).toBe(join(dir, "job-watchdog-ready.json"));
    watchdog.child.kill("SIGKILL");
  });
});
