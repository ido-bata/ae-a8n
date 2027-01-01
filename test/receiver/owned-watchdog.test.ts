/**
 * owned-watchdog (#744, #748): the detached helper that reclaims an
 * owned AE instance when its owner dies. Spawn-contract tests cover
 * the argument surface; the proof/identity helpers are unit-tested
 * against injected censuses — the watch loop's kill behaviour is
 * exercised on the real host.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  recordOwnedReceiverProcess,
  resolveProvenOwned,
  startOwnedInstanceWatchdog,
  terminateProvenOwned,
  type OwnedProcessProof,
  type StartOwnedWatchdogOptions,
} from "../../src/driver/receiver/owned-watchdog.js";
import type { HostProcess } from "../../src/driver/hosts/host-processes.js";

const AE_EXE =
  "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";

const dirs: string[] = [];
function channelDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rx-watchdog-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const base: StartOwnedWatchdogOptions = {
  channelDir: "/tmp/rx-channel",
  ownerPid: 1111,
  ownerStartedAtMs: 1_000,
  platform: "darwin",
};

function proc(pid: number, startedAt: number, executable = AE_EXE): HostProcess {
  return { pid, startedAt, executable };
}

function writeHeartbeat(root: string, pid: number): void {
  writeFileSync(
    join(root, "state.json"),
    JSON.stringify({
      v: 1,
      kind: "in-ae-receiver",
      protocol: 1,
      instance: "rinst0001",
      channel: "chan-abc123",
      lastTick: Date.now(),
      pid,
    }),
  );
  chmodSync(join(root, "state.json"), 0o600);
}

describe("startOwnedInstanceWatchdog", () => {
  it("arms on Windows and confirms readiness through the channel record (#730/#766)", async () => {
    const dir = channelDir();
    const watchdog = startOwnedInstanceWatchdog({
      ...base,
      channelDir: dir,
      platform: "win32",
      readyTimeoutMs: 30,
      spawnWatchdog: () => ({ pid: 123 }) as ChildProcess,
    });
    expect(watchdog.pid).toBe(123);
    expect(Number.isFinite(watchdog.armedAtMonoMs)).toBe(true);
    // No readiness record lands → the arm stays unconfirmed.
    await expect(watchdog.ready).resolves.toBe(false);
  });

  it("does nothing off macOS", () => {
    let spawned = 0;
    const result = startOwnedInstanceWatchdog({
      ...base,
      platform: "linux",
      spawnWatchdog: () => {
        spawned++;
        return undefined;
      },
    });
    expect(spawned).toBe(0);
    expect(result.pid).toBeUndefined();
  });

  it("spawns the detached helper with channel/owner/deadline args", async () => {
    const calls: { script: string; args: readonly string[] }[] = [];
    const now = 1_000_000;
    const result = startOwnedInstanceWatchdog({
      ...base,
      deadlineMs: 60_000,
      readyTimeoutMs: 30,
      now: () => now,
      spawnWatchdog: (script, args) => {
        calls.push({ script, args });
        return { pid: 9999 } as ChildProcess;
      },
    });
    expect(result.pid).toBe(9999);
    expect(calls).toHaveLength(1);
    const { script, args } = calls[0]!;
    expect(script).toMatch(/owned-watchdog\.(js|ts)$/);
    expect(args[0]).toBe("--watchdog");
    expect(args[1]).toBe("/tmp/rx-channel"); // channel dir
    expect(args[2]).toBe("1111"); // owner pid
    expect(args[3]).toBe("1000"); // owner start time
    expect(args[4]).toBe(String(now + 60_000)); // deadline epoch
    // #766: a returned pid is not proof — the arm must not report
    // ready until the helper's own record lands.
    expect(args[5]).toBe(""); // arm id (unset here)
    await expect(result.ready).resolves.toBe(false);
  });

  it("reports ready only when the helper's readiness record lands (#766)", async () => {
    const dir = channelDir();
    const armId = "arm-test-1";
    // Simulate the detached helper's first act: its readiness record,
    // bound to this arm's nonce and its own pid.
    const fake = startOwnedInstanceWatchdog({
      ...base,
      channelDir: dir,
      armId,
      spawnWatchdog: () => ({ pid: process.pid }) as ChildProcess,
    });
    // Before the record exists the arm is unconfirmed.
    writeFileSync(
      join(dir, "watchdog-ready.json"),
      JSON.stringify({ v: 1, armId, pid: process.pid, at: Date.now() }),
    );
    chmodSync(join(dir, "watchdog-ready.json"), 0o600);
    await expect(fake.ready).resolves.toBe(true);
  });

  it("never confirms a stale or foreign readiness record (#766)", async () => {
    const dir = channelDir();
    // A record from a different arm, and one naming a different pid,
    // are both stale evidence — readiness stays false.
    for (const record of [
      { v: 1, armId: "other-arm", pid: 999999999 },
      { v: 1, armId: "arm-x", pid: 999999998 },
    ]) {
      writeFileSync(join(dir, "watchdog-ready.json"), JSON.stringify(record));
      const result = startOwnedInstanceWatchdog({
        ...base,
        channelDir: dir,
        armId: "arm-x",
        readyTimeoutMs: 30,
        spawnWatchdog: () => ({ pid: 999999999 }) as ChildProcess,
      });
      await expect(result.ready).resolves.toBe(false);
    }
  });

  it("reports pid undefined and ready false when the spawn throws", async () => {
    const result = startOwnedInstanceWatchdog({
      ...base,
      spawnWatchdog: () => {
        throw new Error("spawn failed");
      },
    });
    expect(result.pid).toBeUndefined();
    await expect(result.ready).resolves.toBe(false);
  });

  it("reports pid undefined and ready false when the spawn yields no pid", async () => {
    const result = startOwnedInstanceWatchdog({
      ...base,
      spawnWatchdog: () => undefined,
    });
    expect(result.pid).toBeUndefined();
    await expect(result.ready).resolves.toBe(false);
  });

  it("defaults the backstop deadline to six hours", () => {
    const calls: { args: readonly string[] }[] = [];
    const now = 5_000_000;
    startOwnedInstanceWatchdog({
      ...base,
      now: () => now,
      spawnWatchdog: (_s, args) => {
        calls.push({ args });
        return undefined;
      },
    });
    expect(Number(calls[0]!.args[4]) - now).toBe(6 * 60 * 60 * 1000);
  });
});

describe("recordOwnedReceiverProcess + resolveProvenOwned", () => {
  it("proves the recorded pid while pid+start+exe all match", () => {
    const dir = channelDir();
    const proof: OwnedProcessProof = {
      pid: 4242,
      startedAt: 10_000,
      executable: AE_EXE,
    };
    recordOwnedReceiverProcess(dir, proof);
    expect(
      resolveProvenOwned(dir, [proc(4242, 10_500), proc(1111, 1_000, "/usr/bin/true")]),
    ).toEqual({ status: "live", proof });
  });

  it("reports gone when the recorded pid was recycled (start time differs)", () => {
    const dir = channelDir();
    recordOwnedReceiverProcess(dir, {
      pid: 4242,
      startedAt: 10_000,
      executable: AE_EXE,
    });
    // Same pid, same executable, different start → a different process.
    expect(
      resolveProvenOwned(dir, [proc(4242, 99_000)]),
    ).toEqual({ status: "gone" });
    // Same pid, right start, different executable → also gone.
    expect(
      resolveProvenOwned(dir, [proc(4242, 10_000, "/usr/bin/other")]),
    ).toEqual({ status: "gone" });
  });

  it("round-trips job-object evidence through owned.json (#730)", () => {
    const dir = channelDir();
    const proof: OwnedProcessProof = {
      pid: 4242,
      startedAt: 10_000,
      executable: "C:\\AE\\Support Files\\AfterFX.exe",
      identity: "1767225600000000",
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    };
    recordOwnedReceiverProcess(dir, proof);
    const proven = resolveProvenOwned(dir, [
      { ...proc(4242, 10_500, proof.executable), identity: "1767225600000000" },
    ]);
    expect(proven.status).toBe("live");
    if (proven.status === "live") {
      expect(proven.proof.jobName).toBe(proof.jobName);
      expect(proven.proof.jobBirthFileTime).toBe(proof.jobBirthFileTime);
    }
  });

  it("falls back to the heartbeat pid proof when owned.json is absent", () => {
    const dir = channelDir();
    writeHeartbeat(dir, 5555);
    const proven = resolveProvenOwned(dir, [proc(5555, 20_000)]);
    expect(proven.status).toBe("live");
    if (proven.status === "live") {
      expect(proven.proof.pid).toBe(5555);
      expect(proven.proof.startedAt).toBe(20_000);
    }
  });

  it("reports none with no proof files at all", () => {
    const dir = channelDir();
    expect(resolveProvenOwned(dir, [proc(4242, 10_000)])).toEqual({
      status: "none",
    });
  });
});

describe("terminateProvenOwned", () => {
  it("SIGTERMs a verified identity and reports terminated", () => {
    const signals: [number, string][] = [];
    let alive = true;
    let tick = 0;
    const proof: OwnedProcessProof = {
      pid: 4242,
      startedAt: 10_000,
      executable: AE_EXE,
    };
    const outcome = terminateProvenOwned(proof, {
      platform: "darwin",
      processes: () => (alive ? [proc(4242, 10_000)] : []),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        alive = false;
      },
      sleepSync: () => {},
      now: () => (tick += 9_000),
    });
    expect(outcome).toBe("terminated");
    expect(signals).toEqual([[4242, "SIGTERM"]]);
  });

  it("never signals a pid whose identity changed before SIGKILL", () => {
    const signals: [number, string][] = [];
    // The process ignores SIGTERM; mid-grace the pid is recycled.
    let census = [proc(4242, 10_000)];
    const proof: OwnedProcessProof = {
      pid: 4242,
      startedAt: 10_000,
      executable: AE_EXE,
    };
    let tick = 0;
    const outcome = terminateProvenOwned(proof, {
      platform: "darwin",
      processes: () => census,
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGTERM") census = [proc(4242, 77_000, "/usr/bin/other")];
      },
      sleepSync: () => {},
      now: () => {
        tick += 9_000;
        return tick;
      },
    });
    expect(outcome).toBe("terminated");
    expect(signals).toEqual([[4242, "SIGTERM"]]);
  });

  it("reports already-gone without signalling when identity does not match", () => {
    const signals: [number, string][] = [];
    const outcome = terminateProvenOwned(
      { pid: 4242, startedAt: 10_000, executable: AE_EXE },
      {
        platform: "darwin",
        processes: () => [proc(4242, 55_000)],
        signal: (pid, sig) => signals.push([pid, sig]),
      },
    );
    expect(outcome).toBe("already-gone");
    expect(signals).toEqual([]);
  });

  it("binds the named Job Object on win32 — the pid is never signalled (#730)", () => {
    const signals: [number, string][] = [];
    const jobCalls: OwnedProcessProof[] = [];
    const proof: OwnedProcessProof = {
      pid: 4242,
      startedAt: 10_000,
      executable: "C:\\AE\\Support Files\\AfterFX.exe",
      identity: "1767225600000000",
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    };
    const outcome = terminateProvenOwned(proof, {
      platform: "win32",
      // Even a live census entry must not be signalled: with job
      // evidence the kill target is the kernel object.
      processes: () => [],
      signal: (pid, sig) => signals.push([pid, sig]),
      jobCtlSync: (p) => {
        jobCalls.push(p);
        return "terminated";
      },
    });
    expect(outcome).toBe("terminated");
    expect(signals).toEqual([]);
    expect(jobCalls).toEqual([proof]);
  });

  it("accepts already-gone only after an empty fresh census", () => {
    const outcome = terminateProvenOwned({
      pid: 4242,
      startedAt: 10_000,
      executable: "C:\\AE\\Support Files\\AfterFX.exe",
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    }, {
      platform: "win32",
      processes: () => [],
      jobCtlSync: () => "already-gone",
    });
    expect(outcome).toBe("already-gone");
  });

  it("refuses successful job control without an expected executable", () => {
    const outcome = terminateProvenOwned({
      pid: 4242,
      startedAt: 10_000,
      executable: "",
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    }, {
      platform: "win32",
      processes: () => [],
      jobCtlSync: () => "terminated",
    });
    expect(outcome).toBe("still-running");
  });

  it.each([
    ["terminated", "same-install residual"],
    ["terminated", "unknown image"],
    ["terminated", "census failure"],
    ["already-gone", "same-install residual"],
    ["already-gone", "unknown image"],
    ["already-gone", "census failure"],
  ] as const)(
    "does not claim Windows watchdog %s with %s",
    (jobOutcome, scenario) => {
      const signals: [number, string][] = [];
      const proof: OwnedProcessProof = {
        pid: 4242,
        startedAt: 10_000,
        executable: "C:\\AE\\Support Files\\AfterFX.exe",
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
        jobBirthFileTime: "134116992000000000",
      };
      const outcome = terminateProvenOwned(proof, {
        platform: "win32",
        processes: () => {
          if (scenario === "census failure") throw new Error("census unavailable");
          return [proc(9999, 10_000, scenario === "unknown image" ? "" : proof.executable)];
        },
        signal: (pid, sig) => signals.push([pid, sig]),
        jobCtlSync: () => jobOutcome,
      });
      expect(outcome).toBe("still-running");
      expect(signals).toEqual([]);
    },
  );

  it("reports identity-lost without ever falling back to a bare-pid signal", () => {
    const signals: [number, string][] = [];
    let calls = 0;
    const outcome = terminateProvenOwned(
      {
        pid: 4242,
        startedAt: 10_000,
        executable: "C:\\AE\\Support Files\\AfterFX.exe",
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      },
      {
        platform: "win32",
        processes: () => [proc(4242, 10_000)],
        signal: (pid, sig) => signals.push([pid, sig]),
        jobCtlSync: () => { calls++; return "terminated"; },
      },
    );
    expect(outcome).toBe("identity-lost");
    expect(signals).toEqual([]);
    expect(calls).toBe(0);
  });
});
