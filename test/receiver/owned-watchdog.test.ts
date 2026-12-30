/**
 * owned-watchdog (#744): the detached helper that reclaims an owned AE
 * instance when its owner dies. The watch loop itself runs in a spawned
 * `node` process; these tests cover the spawn contract and the
 * platform/argument surface — the loop's kill behaviour is exercised on
 * the real host.
 */
import { describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";

import {
  startOwnedInstanceWatchdog,
  type StartOwnedWatchdogOptions,
} from "../../src/driver/receiver/owned-watchdog.js";

const base: StartOwnedWatchdogOptions = {
  ownedPid: 4242,
  ownerPid: 1111,
  platform: "darwin",
};

describe("startOwnedInstanceWatchdog", () => {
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

  it("spawns the detached helper with owned/owner/deadline args", () => {
    const calls: { script: string; args: readonly string[] }[] = [];
    const now = 1_000_000;
    const result = startOwnedInstanceWatchdog({
      ...base,
      deadlineMs: 60_000,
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
    expect(args[1]).toBe("4242"); // owned pid
    expect(args[2]).toBe("1111"); // owner pid
    expect(args[3]).toBe(String(now + 60_000)); // deadline epoch
  });

  it("reports pid undefined when the spawn throws", () => {
    const result = startOwnedInstanceWatchdog({
      ...base,
      spawnWatchdog: () => {
        throw new Error("spawn failed");
      },
    });
    expect(result.pid).toBeUndefined();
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
    expect(Number(calls[0]!.args[3]) - now).toBe(6 * 60 * 60 * 1000);
  });
});
