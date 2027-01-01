/**
 * Contract tests for the owned receiver instance launcher (#742).
 *
 * Both seams are injected: `launchOpen` stands in for `open -n` inside
 * the GUI session, and `processes` is a hand-fed census. Nothing here
 * starts a real After Effects.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { HostProcess } from "../../src/driver/hosts/host-processes.js";
import { canonicalWindowsPath } from "./windows-path.js";
import type { MacSession } from "../../src/driver/runtime/mac-session.js";
import type { OwnedJobHolder, OwnedJobReport } from "../../src/driver/receiver/instance.js";
import { windowsJobControlEncodedCommand, windowsJobHolderEncodedCommand } from "../../src/driver/receiver/job-holder.js";
import {
  launchOwnedReceiverInstance,
  ownedInstanceOpenArgs,
  RECEIVER_CHANNEL_ENV,
  terminateOwnedReceiverInstance,
} from "../../src/driver/receiver/instance.js";

const dirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function fakeBundle(): { installDir: string; bundle: string; executable: string } {
  const bundle = join(tmpDir("a8n-owned-app-"), "Fake After Effects.app");
  const macos = join(bundle, "Contents", "MacOS");
  mkdirSync(macos, { recursive: true });
  const executable = join(macos, "After Effects");
  writeFileSync(executable, "");
  return { installDir: bundle, bundle, executable };
}

const GUI_SESSION: MacSession = {
  uid: 501,
  username: "tester",
  asid: 1,
  kind: "Aqua",
};

function aeProcess(pid: number, executable: string): HostProcess {
  return { pid, startedAt: 1_000, executable };
}

/** A fake Windows install: `<dir>\Support Files\AfterFX.exe` must exist. */
function fakeWindowsInstall(): { installDir: string; executable: string } {
  // Canonicalize DOS 8.3 segments (`RUNNER~1` under the CI runner's
  // TEMP): an install spelling with one makes every install-scope
  // comparison undecidable by design (#332).
  const installDir = canonicalWindowsPath(tmpDir("a8n-owned-win-"));
  const support = join(installDir, "Support Files");
  mkdirSync(support, { recursive: true });
  const executable = join(support, "AfterFX.exe");
  writeFileSync(executable, "");
  return { installDir, executable };
}

const WIN_IDENTITY = "1767225600000000";

function winProcess(pid: number, executable: string, identity = WIN_IDENTITY): HostProcess {
  return { pid, startedAt: 1_700_000_000_000, executable, identity };
}

function fakeJobHolder(
  report: number | OwnedJobReport | Error,
): {
  holder: OwnedJobHolder;
  killed: () => boolean;
} {
  let killed = false;
  return {
    killed: () => killed,
    holder: {
      report:
        report instanceof Error
          ? Promise.reject(report)
          : Promise.resolve(
              typeof report === "number"
                ? { pid: report, birthFileTime: "134116992000000000", jobName: "A8NJob-0123456789abcdef0123456789abcdef" }
                : report,
            ),
      kill: () => {
        killed = true;
      },
    },
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("launchOwnedReceiverInstance", () => {
  it("refuses platforms other than macOS", async () => {
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        platform: "linux",
        session: GUI_SESSION,
      }),
    ).rejects.toThrow(/only implemented on macOS/);
  });

  it("refuses when there is no GUI session", async () => {
    const { installDir } = fakeBundle();
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "darwin",
        session: null,
      }),
    ).rejects.toThrow(/no GUI session/);
  });

  it("opens a new instance with the channel env and attributes the new pid", async () => {
    const { installDir, bundle, executable } = fakeBundle();
    const channel = join(tmpDir("a8n-owned-channel-"), "chan");
    const calls: { bundle: string; env: readonly string[] }[] = [];
    let procs: HostProcess[] = [];
    const owned = await launchOwnedReceiverInstance({
      channelDir: channel,
      installDir,
      platform: "darwin",
      session: GUI_SESSION,
      processes: () => procs,
      launchOpen: (b, env) => {
        calls.push({ bundle: b, env });
        procs = [aeProcess(777, executable)];
      },
      sleep: async () => {},
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bundle).toBe(bundle);
    expect(calls[0]!.env).toContain(`${RECEIVER_CHANNEL_ENV}=${channel}`);
    expect(owned.pid).toBe(777);
    expect(owned.executable).toBe(executable);
    expect(owned.bundle).toBe(bundle);
  });

  it("ignores pre-existing After Effects processes when attributing", async () => {
    const { installDir, executable } = fakeBundle();
    const calls: { bundle: string; env: readonly string[] }[] = [];
    const owned = await launchOwnedReceiverInstance({
      channelDir: "/tmp/channel",
      installDir,
      platform: "darwin",
      session: GUI_SESSION,
      processes: () => [
        aeProcess(111, executable), // the user's own instance
        aeProcess(222, executable), // a second pre-existing one
        aeProcess(999, "/usr/bin/other"), // unrelated
      ],
      launchOpen: (b, env) => {
        calls.push({ bundle: b, env });
      },
      // No new pid ever appears → bounded timeout.
      spawnTimeoutMs: 30,
      sleep: async () => {},
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(owned).toBeInstanceOf(Error);
    expect((owned as Error).message).toMatch(/no new After Effects process/);
  });
});

describe("ownedInstanceOpenArgs", () => {
  it("passes startup suppressions through --args after the bundle (#744)", () => {
    const args = ownedInstanceOpenArgs("/Applications/AE.app", [
      "AE_A8N_RECEIVER_CHANNEL=/tmp/chan",
    ]);
    expect(args).toEqual([
      "-n",
      "-g",
      "--env",
      "AE_A8N_RECEIVER_CHANNEL=/tmp/chan",
      "/Applications/AE.app",
      "--args",
      "-noerr",
      "-ApplePersistenceIgnoreState",
      "YES",
    ]);
  });
});

describe("terminateOwnedReceiverInstance", () => {
  it("reports already-gone for a pid absent from the census", async () => {
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "darwin",
      processes: () => [],
    });
    expect(result.outcome).toBe("already-gone");
  });

  it("SIGTERMs first and reports terminated when the process exits", async () => {
    const signals: NodeJS.Signals[] = [];
    let alive = true;
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "darwin",
      processes: () => (alive ? [aeProcess(1234, "/x")] : []),
      signal: (_pid, sig) => {
        signals.push(sig);
        alive = false;
      },
      sleep: async () => {},
    });
    expect(signals).toEqual(["SIGTERM"]);
    expect(result.outcome).toBe("terminated");
  });

  it("escalates to SIGKILL when SIGTERM does not stop the process", async () => {
    const signals: NodeJS.Signals[] = [];
    let dead = false;
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "darwin",
      processes: () => (dead ? [] : [aeProcess(1234, "/x")]),
      signal: (_pid, sig) => {
        signals.push(sig);
        if (sig === "SIGKILL") dead = true;
      },
      termGraceMs: 1,
      killTimeoutMs: 1_000,
      sleep: async () => {},
    });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(result.outcome).toBe("killed");
  });

  it("reports still-running when the process survives SIGKILL", async () => {
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "darwin",
      processes: () => [aeProcess(1234, "/x")],
      signal: () => {},
      termGraceMs: 1,
      killTimeoutMs: 1,
      sleep: async () => {},
    });
    expect(result.outcome).toBe("still-running");
  });
});

describe("launchOwnedReceiverInstance win32 Job Object route (#730)", () => {
  it("refuses the production holder without a watchdog pid", async () => {
    const { installDir } = fakeWindowsInstall();
    await expect(launchOwnedReceiverInstance({
      channelDir: "/tmp/channel", installDir, platform: "win32",
      processes: () => [],
    })).rejects.toThrow(/requires a watchdog pid/);
  });

  it("attributes the holder-reported pid through the census", { timeout: 30_000 }, async () => {
    const { installDir, executable } = fakeWindowsInstall();
    const channel = join(tmpDir("a8n-owned-chan-"), "chan");
    const { holder, killed } = fakeJobHolder(4242);
    const calls: { exe: string; dir: string }[] = [];
    let procs: HostProcess[] = [];
    const owned = await launchOwnedReceiverInstance({
      channelDir: channel,
      installDir,
      platform: "win32",
      processes: () => procs,
      spawnJobHolder: (exe, dir) => {
        calls.push({ exe, dir });
        procs = [winProcess(4242, executable)];
        return holder;
      },
      sleep: async () => {},
    });
    expect(calls).toEqual([{ exe: executable, dir: channel }]);
    expect(owned.pid).toBe(4242);
    expect(owned.executable).toBe(executable);
    expect(owned.identity).toBe(WIN_IDENTITY);
    expect(owned.bundle).toBe(executable);
    expect(killed()).toBe(false);
  });

  it("kills the holder when it reports an error", async () => {
    const { installDir } = fakeWindowsInstall();
    const { holder, killed } = fakeJobHolder(new Error("AssignProcessToJobObject: access denied"));
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "win32",
        processes: () => [],
        spawnJobHolder: () => holder,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/AssignProcessToJobObject/);
    expect(killed()).toBe(true);
  });

  it("refuses a pid the census attributes to a different install", async () => {
    const { installDir } = fakeWindowsInstall();
    const { holder, killed } = fakeJobHolder(4242);
    const foreign = "D:/Other/Support Files/AfterFX.exe";
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "win32",
        processes: () => [winProcess(4242, foreign)],
        spawnJobHolder: () => holder,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/different install/);
    expect(killed()).toBe(true);
  });

  it("kills the holder when the reported pid never reaches the census", async () => {
    const { installDir } = fakeWindowsInstall();
    const { holder, killed } = fakeJobHolder(4242);
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "win32",
        processes: () => [],
        spawnJobHolder: () => holder,
        spawnTimeoutMs: 20,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/never appeared in the process census/);
    expect(killed()).toBe(true);
  });

  it("refuses before spawning when the same install already runs (zero-spawn)", async () => {
    const { installDir, executable } = fakeWindowsInstall();
    let spawns = 0;
    const { holder } = fakeJobHolder(4242);
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "win32",
        // The user's own instance of THIS install is already up.
        processes: () => [winProcess(111, executable)],
        spawnJobHolder: () => {
          spawns++;
          return holder;
        },
        sleep: async () => {},
      }),
    ).rejects.toThrow(/already running/);
    // Zero-spawn proof: no holder, no job, no process was created.
    expect(spawns).toBe(0);
  });

  it("refuses before spawning on an undecidable same-install candidate", async () => {
    const { installDir } = fakeWindowsInstall();
    let spawns = 0;
    const { holder } = fakeJobHolder(4242);
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "win32",
        // Empty ExecutablePath → windowsSameInstall is undecidable;
        // fail-closed means it still blocks the spawn.
        processes: () => [winProcess(111, "")],
        spawnJobHolder: () => {
          spawns++;
          return holder;
        },
        sleep: async () => {},
      }),
    ).rejects.toThrow(/already running/);
    expect(spawns).toBe(0);
  });

  it("still launches when only a DIFFERENT install's AE is running", async () => {
    const { installDir, executable } = fakeWindowsInstall();
    const { holder } = fakeJobHolder(4242);
    let procs: HostProcess[] = [
      winProcess(111, "D:/Other AE/Support Files/AfterFX.exe"),
    ];
    const owned = await launchOwnedReceiverInstance({
      channelDir: "/tmp/channel",
      installDir,
      platform: "win32",
      processes: () => procs,
      spawnJobHolder: () => {
        procs = [...procs, winProcess(4242, executable)];
        return holder;
      },
      sleep: async () => {},
    });
    expect(owned.pid).toBe(4242);
  });

  it("binds the birth FILETIME + job name into the owned proof", async () => {
    const { installDir, executable } = fakeWindowsInstall();
    // WIN_IDENTITY '1767225600000000' unix-µs ↔ FILETIME
    // 134116992000000000 (µs*10 + 1601→1970 offset, exact).
    const birthFileTime = "134116992000000000";
    const { holder } = fakeJobHolder({
      pid: 4242,
      birthFileTime,
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
    });
    let procs: HostProcess[] = [];
    const owned = await launchOwnedReceiverInstance({
      channelDir: "/tmp/channel",
      installDir,
      platform: "win32",
      processes: () => procs,
      spawnJobHolder: () => {
        procs = [winProcess(4242, executable)];
        return holder;
      },
      sleep: async () => {},
    });
    expect(owned.jobName).toBe("A8NJob-0123456789abcdef0123456789abcdef");
    expect(owned.jobBirthFileTime).toBe(birthFileTime);
    expect(owned.identity).toBe(WIN_IDENTITY);
  });

  it("refuses when the birth FILETIME contradicts the census identity", async () => {
    const { installDir, executable } = fakeWindowsInstall();
    const { holder, killed } = fakeJobHolder({
      pid: 4242,
      // A FILETIME that converts to a DIFFERENT unix-µs identity (the
      // floor division needs a ≥10-tick gap) — the pid was recycled
      // between birth and census.
      birthFileTime: "134116992000000010",
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
    });
    let procs: HostProcess[] = [];
    await expect(
      launchOwnedReceiverInstance({
        channelDir: "/tmp/channel",
        installDir,
        platform: "win32",
        processes: () => procs,
        spawnJobHolder: () => {
          procs = [winProcess(4242, executable)];
          return holder;
        },
        sleep: async () => {},
      }),
    ).rejects.toThrow(/birth identity does not match/);
    expect(killed()).toBe(true);
  });

  it.each([
    ["missing birth", { pid: 4242, jobName: "A8NJob-0123456789abcdef0123456789abcdef" }],
    ["missing job", { pid: 4242, birthFileTime: "134116992000000000" }],
  ])("kills the holder for a report with %s", async (_label, report) => {
    const { installDir } = fakeWindowsInstall();
    const { holder, killed } = fakeJobHolder(report);
    await expect(launchOwnedReceiverInstance({
      channelDir: "/tmp/channel", installDir, platform: "win32",
      processes: () => [], spawnJobHolder: () => holder,
    })).rejects.toThrow(/incomplete Windows job birth report/);
    expect(killed()).toBe(true);
  });

  it.each(["missing identity", "unknown image", "census failure", "conflict"])(
    "kills the holder when confirmation finds %s",
    async (scenario) => {
      const { installDir, executable } = fakeWindowsInstall();
      const { holder, killed } = fakeJobHolder(4242);
      let spawned = false;
      await expect(launchOwnedReceiverInstance({
        channelDir: "/tmp/channel", installDir, platform: "win32",
        processes: () => {
          if (!spawned) return [];
          if (scenario === "census failure") throw new Error("census failed");
          if (scenario === "missing identity") return [{ pid: 4242, startedAt: 1, executable }];
          if (scenario === "unknown image") return [winProcess(4242, "")];
          return [winProcess(4242, executable), winProcess(999, executable)];
        },
        spawnJobHolder: () => { spawned = true; return holder; },
      })).rejects.toThrow();
      expect(killed()).toBe(true);
    },
  );
});

describe("terminateOwnedReceiverInstance win32 (#730)", () => {
  const executable =
    "C:/Program Files/Adobe/Adobe After Effects 2025/Support Files/AfterFX.exe";

  it("refuses an absent pid without job proof", async () => {
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      processes: () => [],
    });
    expect(result.outcome).toBe("still-running");
  });

  it("never signals even an exact identity without job proof", async () => {
    const signals: NodeJS.Signals[] = [];
    let alive = true;
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      processes: () => (alive ? [winProcess(1234, executable)] : []),
      signal: (_pid, sig) => {
        signals.push(sig);
        alive = false;
      },
      expected: { startedAt: 1_700_000_000_000, executable, identity: WIN_IDENTITY },
      sleep: async () => {},
    });
    expect(signals).toEqual([]);
    expect(result.outcome).toBe("still-running");
  });

  it("never signals a recycled pid whose identity differs", async () => {
    const signals: NodeJS.Signals[] = [];
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      processes: () => [winProcess(1234, executable, "1767225609000000")],
      signal: (_pid, sig) => {
        signals.push(sig);
      },
      expected: { startedAt: 1_700_000_000_000, executable, identity: WIN_IDENTITY },
      sleep: async () => {},
    });
    expect(signals).toEqual([]);
    expect(result.outcome).toBe("still-running");
  });

  it("does not fall back to startedAt evidence", async () => {
    const signals: NodeJS.Signals[] = [];
    let alive = true;
    const noIdentity = { pid: 1234, startedAt: 1_700_000_000_000, executable };
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      processes: () => (alive ? [noIdentity] : []),
      signal: (_pid, sig) => {
        signals.push(sig);
        alive = false;
      },
      expected: { startedAt: 1_700_000_000_000, executable },
      sleep: async () => {},
    });
    expect(signals).toEqual([]);
    expect(result.outcome).toBe("still-running");
  });

  it("binds the named Job Object instead of signalling a bare pid", async () => {
    const signals: NodeJS.Signals[] = [];
    const requests: { jobName: string; pid: number; birthFileTime?: string }[] = [];
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      processes: () => [],
      signal: (_pid, sig) => {
        signals.push(sig);
      },
      jobCtl: (req) => {
        requests.push(req);
        return Promise.resolve("terminated" as const);
      },
      expected: {
        startedAt: 1_700_000_000_000,
        executable,
        identity: WIN_IDENTITY,
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
        jobBirthFileTime: "134116992000000000",
      },
      sleep: async () => {},
    });
    // The kill target is the kernel job object — the pid is evidence
    // for the helper's member check, never a signal destination.
    expect(signals).toEqual([]);
    expect(requests).toEqual([
      {
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
        pid: 1234,
        birthFileTime: "134116992000000000",
      },
    ]);
    expect(result.outcome).toBe("terminated");
  });

  it("accepts already-gone only after an empty fresh census", async () => {
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      expected: {
        executable,
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
        jobBirthFileTime: "134116992000000000",
      },
      processes: () => [],
      jobCtl: () => Promise.resolve("already-gone"),
    });
    expect(result.outcome).toBe("already-gone");
  });

  it("refuses successful job control when the expected executable is absent", async () => {
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      expected: {
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
        jobBirthFileTime: "134116992000000000",
      },
      processes: () => [],
      jobCtl: () => Promise.resolve("terminated"),
    });
    expect(result.outcome).toBe("still-running");
  });

  it.each([
    ["terminated", "same-install residual"],
    ["terminated", "unknown image"],
    ["terminated", "census failure"],
    ["already-gone", "same-install residual"],
    ["already-gone", "unknown image"],
    ["already-gone", "census failure"],
  ] as const)(
    "does not claim Windows %s with %s",
    async (jobOutcome, scenario) => {
      const signals: NodeJS.Signals[] = [];
      const result = await terminateOwnedReceiverInstance(1234, {
        platform: "win32",
        expected: {
          executable,
          jobName: "A8NJob-0123456789abcdef0123456789abcdef",
          jobBirthFileTime: "134116992000000000",
        },
        processes: () => {
          if (scenario === "census failure") throw new Error("census unavailable");
          return [winProcess(9999, scenario === "unknown image" ? "" : executable)];
        },
        jobCtl: () => Promise.resolve(jobOutcome),
        signal: (_pid, sig) => { signals.push(sig); },
      });
      expect(result.outcome).toBe("still-running");
      expect(signals).toEqual([]);
    },
  );

  it("reports still-running when the job helper cannot prove reclaim", async () => {
    const signals: NodeJS.Signals[] = [];
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      processes: () => [winProcess(1234, executable)],
      signal: (_pid, sig) => {
        signals.push(sig);
      },
      jobCtl: () => Promise.resolve("identity-lost" as const),
      expected: {
        executable,
        jobName: "A8NJob-0123456789abcdef0123456789abcdef",
        jobBirthFileTime: "134116992000000000",
      },
      sleep: async () => {},
    });
    expect(signals).toEqual([]);
    expect(result.outcome).toBe("still-running");
  });

  it("refuses a job name without a birth stamp without calling control", async () => {
    let calls = 0;
    const result = await terminateOwnedReceiverInstance(1234, {
      platform: "win32",
      expected: { jobName: "A8NJob-0123456789abcdef0123456789abcdef" },
      jobCtl: () => { calls++; return Promise.resolve("terminated"); },
    });
    expect(result.outcome).toBe("still-running");
    expect(calls).toBe(0);
  });
});

it.skipIf(process.platform !== "win32")("compiles Windows job helpers and isolates install locks", () => {
  const holderEncoded = windowsJobHolderEncodedCommand();
  const controlEncoded = windowsJobControlEncodedCommand();
  expect(holderEncoded.length).toBeLessThan(32_000);
  expect(controlEncoded.length).toBeLessThan(32_000);
  const source = (encoded: string) => {
    const ps = Buffer.from(encoded, "base64").toString("utf16le");
    const match = /\$code = @'\r?\n([\s\S]*?)\r?\n'@/.exec(ps);
    expect(match).not.toBeNull();
    return Buffer.from(match![1]!, "utf8").toString("base64");
  };
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:A8N_TEST_HOLDER)))
Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:A8N_TEST_CONTROL)))
$lock = [A8NJobHolder]::AcquireInstallLock($env:A8N_TEST_EXE)
try {
  try {
    $other = [A8NJobHolder]::AcquireInstallLock($env:A8N_TEST_EXE)
    $other.ReleaseMutex()
    $other.Dispose()
    throw 'second lock acquired'
  } catch {
    if ($_.Exception.Message -notmatch 'already owned') { throw }
  }
} finally { $lock.ReleaseMutex(); $lock.Dispose() }
$name = 'A8NJob-' + [Guid]::NewGuid().ToString('N')
if ([A8NJobControl]::Run($name, 1, '134116992000000000') -ne 0) { throw 'control failed' }
`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...process.env,
      PSModulePath: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"),
      A8N_TEST_HOLDER: source(holderEncoded),
      A8N_TEST_CONTROL: source(controlEncoded),
      A8N_TEST_EXE: join(tmpDir("a8n-lock-"), "synthetic.exe"),
    },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("A8N_JOB_OUTCOME=already-gone");
}, 90_000);
