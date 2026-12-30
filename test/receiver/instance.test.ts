/**
 * Contract tests for the owned receiver instance launcher (#742).
 *
 * Both seams are injected: `launchOpen` stands in for `open -n` inside
 * the GUI session, and `processes` is a hand-fed census. Nothing here
 * starts a real After Effects.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { HostProcess } from "../../src/driver/hosts/host-processes.js";
import type { MacSession } from "../../src/driver/runtime/mac-session.js";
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
