import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parseSyntheticClosure,
  runWin32SyntheticJob,
  SyntheticLease,
} from "../../src/admission/jobwatchdog.js";

const scripts = fileURLToPath(new URL("../../scripts/", import.meta.url));
const runId = "a".repeat(32);
const sample = {
  runId, pid: 123, startFileTime: "133876543210987654",
  tMs: 2000, dMs: 5000, resumedMs: 5, forcedMs: 2000, zeroMs: 2020, active: 0,
  frequency: 10000, armedTicks: 42, resumedTicks: 50, requestTicks: 20000,
  returnedTicks: 20040, zeroTicks: 20200, terminated: true,
};

describe("Win32 synthetic closure", () => {
  it("keeps a lost attempt across restarts until the matching in-budget receipt", () => {
    const dir = join(scripts, "..", ".tmp", "runs", randomBytes(16).toString("hex"));
    const restart = () => new SyntheticLease(dir, "a".repeat(64));
    const next = "b".repeat(32);
    restart().claim(runId);
    const output = JSON.stringify(sample);
    expect(() => restart().claim(next)).toThrow(/QUARANTINE/);
    expect(() => restart().settle(next, output)).toThrow();
    expect(() => new SyntheticLease(dir, "b".repeat(64)).settle(runId, output)).toThrow();
    expect(() => restart().settle(runId, "")).toThrow();
    expect(() => restart().settle(runId, JSON.stringify({ ...sample, requestTicks: 20001 }))).toThrow();
    expect(() => restart().claim(next)).toThrow(/QUARANTINE/);
    restart().settle(runId, output);
    restart().claim(next);
    expect(() => restart().settle(runId, output)).toThrow();
    expect(() => restart().claim(runId)).toThrow(/QUARANTINE/);
  });

  it("requires a fresh, complete and ordered observation", () => {
    expect(parseSyntheticClosure(JSON.stringify(sample), runId)).toEqual(sample);
    for (const invalid of [
      { runId: "b".repeat(32) }, { pid: 0 }, { startFileTime: undefined },
      { tMs: 1 }, { dMs: 10000 }, { resumedMs: 2000 }, { forcedMs: 1999 },
      { zeroMs: 2000 }, { zeroMs: 5000 }, { active: 1 }, { active: undefined },
      { requestTicks: 20001 }, { requestTicks: 20030, forcedMs: 2003 },
      { armedTicks: 51 }, { returnedTicks: 19999 }, { terminated: false },
      { zeroTicks: 50000, zeroMs: 5000 }, { frequency: 0 },
    ]) {
      expect(() => parseSyntheticClosure(JSON.stringify({ ...sample, ...invalid }), runId)).toThrow();
    }
  });

  it("refuses the old CLI and API before spawning the owner", async () => {
    const args = ["--win32-synthetic", "--spawn-file", "stale.json"];
    const cli = spawnSync(process.execPath, ["admission.mjs", ...args], {
      cwd: scripts, encoding: "utf8", timeout: 5000,
    });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain("BLOCKED");
    // @ts-expect-error JS callers cannot redirect the owner or supply a PID either.
    await expect(runWin32SyntheticJob({ spawnFilePath: "stale.json" })).rejects.toThrow("BLOCKED");
  });

  it.skipIf(process.platform === "win32")("blocks off Windows", async () => {
    await expect(runWin32SyntheticJob()).rejects.toThrow("BLOCKED");
  });
});

it("compiles the owner and refuses legacy arguments without invoking Win32", (ctx) => {
  const check = `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path ./job-boundary.cs
    if ([SyntheticJob].GetMethod('RunManagedFixture')) { exit 6 }
    & ./job-launcher.ps1 --exe other.exe
    if ($LASTEXITCODE -ne 2) { exit 3 }
    & ./job-watchdog.ps1 --spawn-file stale.json
    if ($LASTEXITCODE -ne 2) { exit 4 }
    & ./job-watchdog.ps1 --win32-synthetic ${runId} --ready stale.json
    if ($LASTEXITCODE -ne 2) { exit 5 }
    exit 0
  `;
  const shell = process.platform === "win32"
    ? String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` : "pwsh";
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", check], {
    cwd: scripts, encoding: "utf8", timeout: 90_000,
  });
  if (process.platform !== "win32" && result.error && "code" in result.error && result.error.code === "ENOENT") ctx.skip();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr.match(/BLOCKED/g)).toHaveLength(3);
}, 95_000);

// Explicit opt-in on a supported Windows host; no AE, GUI, or arbitrary command.
const nativeJob = it.runIf(
  process.platform === "win32" && process.arch === "x64" &&
  release().startsWith("10.") && Number(release().split(".")[2]) >= 14393 &&
  process.env["AE_A8N_WIN32_SYNTHETIC"] === "1",
);

nativeJob("terminates the fixed sleeper in its creation Job and observes zero by D", async () => {
  const result = await runWin32SyntheticJob();
  expect(result.active).toBe(0);
  expect(result.resumedMs).toBeLessThan(result.tMs);
  console.info("synthetic timing", result);
  expect(result.requestTicks).toBeLessThanOrEqual(2 * result.frequency);
  expect(result.zeroMs).toBeLessThan(result.dMs);
}, 40_000);

nativeJob("a disconnected controller without a complete grant cannot start the workload", () => {
  const result = spawnSync(process.execPath, ["job-owner.mjs", runId], {
    cwd: scripts, encoding: "utf8", input: runId.slice(0, 31), timeout: 7_000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("ownership not transferred");
  expect(result.stdout).toBe("");
});

nativeJob("the owner enforces T/D after the controller exits", async () => {
  // The controller's pipe closes on exit. Give the owner an exclusive
  // output handle instead; only this fixture reads it, never admission.
  const nonce = randomBytes(16).toString("hex");
  const dir = join(scripts, "..", ".tmp", "runs", `controller-${nonce}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "closure.json");
  const controller = `
    const { spawn } = require("node:child_process");
    const fd = require("node:fs").openSync(process.argv[2], "wx", 0o600);
    const owner = spawn(process.execPath, ["job-owner.mjs", process.argv[1]],
      { detached: true, windowsHide: true, stdio: ["pipe", fd, fd] });
    owner.once("spawn", () => owner.stdin.end(process.argv[1], () => process.exit(73)));
  `;
  const result = spawnSync(process.execPath, ["-e", controller, nonce, path], {
    cwd: scripts, encoding: "utf8", windowsHide: true, timeout: 5_000,
  });
  expect(result.status, result.stderr).toBe(73);
  expect(result.stderr).toBe("");
  const limit = performance.now() + 30_000;
  let output = readFileSync(path, "utf8");
  expect(output).toBe("");
  while (!output.endsWith("\n") && performance.now() < limit) {
    await sleep(50);
    output = readFileSync(path, "utf8");
  }
  const closure = parseSyntheticClosure(output, nonce);
  console.info("controller exited before waiting", closure);
  expect(closure.active).toBe(0);
}, 40_000);
