/**
 * `measureWindowsSessionId` memoization (#702).
 *
 * A process's own session id is fixed at creation, so a successful
 * measurement is reused for the process's life — session-open recovery
 * wiring, per-action session re-proof, and supervision all used to pay a
 * fresh synchronous `powershell.exe` spawn for the same answer. A failed
 * measurement is transient and must never be cached.
 *
 * The platform guard is exercised by overriding `process.platform`;
 * `execFileSync` is mocked so no PowerShell actually runs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execFileSync: vi.fn() }));

vi.mock("node:child_process", () => ({ execFileSync: mocks.execFileSync }));

import {
  measureWindowsSessionId,
  resetWindowsSessionMeasurement,
} from "../../src/platform/windows/session/measurement.js";

const realPlatform = process.platform;

function setPlatform(value: string): void {
  Object.defineProperty(process, "platform", { value });
}

beforeEach(() => {
  setPlatform("win32");
  mocks.execFileSync.mockReset();
  resetWindowsSessionMeasurement();
});

afterEach(() => {
  setPlatform(realPlatform);
  resetWindowsSessionMeasurement();
});

describe("measureWindowsSessionId", () => {
  it("returns null off Windows without spawning anything", () => {
    setPlatform("darwin");
    expect(measureWindowsSessionId()).toBeNull();
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it("measures once and reuses the answer for the process's life", () => {
    mocks.execFileSync.mockReturnValue("3\n");
    expect(measureWindowsSessionId()).toBe(3);
    expect(measureWindowsSessionId()).toBe(3);
    expect(measureWindowsSessionId()).toBe(3);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed measurement — the next caller retries", () => {
    mocks.execFileSync.mockImplementationOnce(() => {
      throw new Error("powershell unavailable");
    });
    expect(measureWindowsSessionId()).toBeNull();
    mocks.execFileSync.mockReturnValue("7\n");
    expect(measureWindowsSessionId()).toBe(7);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });

  it("does not cache an unparseable answer", () => {
    mocks.execFileSync.mockReturnValueOnce("not-a-number\n");
    expect(measureWindowsSessionId()).toBeNull();
    mocks.execFileSync.mockReturnValue("9\n");
    expect(measureWindowsSessionId()).toBe(9);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });

  it("resetWindowsSessionMeasurement forgets the cached answer", () => {
    mocks.execFileSync.mockReturnValue("3\n");
    expect(measureWindowsSessionId()).toBe(3);
    resetWindowsSessionMeasurement();
    expect(measureWindowsSessionId()).toBe(3);
    expect(mocks.execFileSync).toHaveBeenCalledTimes(2);
  });
});
