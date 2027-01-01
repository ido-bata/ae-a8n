import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { diagnoseCua } from "../../src/index.js";

type Callback = (error: Error | null, stdout: string, stderr: string) => void;
const { execFile } = vi.hoisted(() => ({
  execFile: vi.fn<(file: string, args: string[], options: object, callback: Callback) => unknown>(),
}));
vi.mock("node:child_process", async (original) => ({
  ...await original<object>(),
  execFile,
}));

const running = "Cua Driver daemon is running\n  socket: /tmp/cua-driver.sock\n  pid: 314\n";

function describeTool(name: string, properties: Record<string, string>, required: string[] = []): string {
  return `name: ${name}\n\ndescription:\nAdvertised tool.\n\ninput_schema:\n${JSON.stringify({
    type: "object",
    properties: Object.fromEntries(Object.entries(properties).map(([key, type]) => [key, { type }])),
    required,
  })}\n`;
}

const descriptions: Record<string, string> = {
  list_windows: describeTool("list_windows", { pid: "integer", session: "string" }),
  get_window_state: describeTool("get_window_state", {
    pid: "integer", window_id: "integer", session: "string", include_screenshot: "boolean",
  }, ["pid", "window_id"]),
  end_session: describeTool("end_session", { session: "string" }),
};

const cliChild = () => ({
  pid: 123,
  exitCode: null as number | null,
  signalCode: null,
  kill: vi.fn(),
  stdin: { destroy: vi.fn() },
  stdout: { destroy: vi.fn() },
  stderr: { destroy: vi.fn() },
  unref: vi.fn(),
});

function commands(): string[][] {
  return execFile.mock.calls.map(([file, args]) => [file, ...args]);
}

describe("diagnoseCua", () => {
  beforeEach(() => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }) as NodeJS.Process);
    execFile.mockReset().mockImplementation((_file, args, _options, callback) => {
      const stdout = args[0] === "--version" ? "cua-driver 0.73.7\n" :
        args[0] === "status" ? running : descriptions[args[1] ?? ""] ?? "";
      queueMicrotask(() => callback(null, stdout, ""));
      return cliChild();
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reports discovery with an unverified target and only executes discovery commands", async () => {
    await expect(diagnoseCua()).resolves.toMatchObject({
      verdict: "discovered", code: "target-unverified",
      version: "cua-driver 0.73.7", daemonRunning: true,
      advertisedTools: { list_windows: true, get_window_state: true, end_session: true },
    });
    expect(commands()).toEqual([
      ["cua-driver", "--version"], ["cua-driver", "status"],
      ["cua-driver", "describe", "list_windows"],
      ["cua-driver", "describe", "get_window_state"],
      ["cua-driver", "describe", "end_session"],
    ]);
  });

  it.each([0, NaN, Infinity, 30_001])("refuses timeoutMs=%s without spawning", async (timeoutMs) => {
    await expect(diagnoseCua({ timeoutMs })).resolves.toMatchObject({ verdict: "refused", code: "invalid-options" });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("rejects caller-provided targeting and transport rather than contacting a window", async () => {
    const options = { timeoutMs: 3_000, pid: 42, windowId: 8, owned: true, bin: "alternative-cua", permit: "allow" };
    await expect(diagnoseCua(options)).resolves.toMatchObject({ verdict: "refused", code: "invalid-options" });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("does not spawn on a different OS", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }) as NodeJS.Process);
    await expect(diagnoseCua()).resolves.toMatchObject({ verdict: "refused", code: "unsupported-platform" });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("does not check daemon status for a CLI version with a different build suffix", async () => {
    execFile.mockImplementationOnce((_file, _args, _options, callback) => {
      queueMicrotask(() => callback(null, "cua-driver 0.73.7-dev\n", ""));
      return cliChild();
    });
    await expect(diagnoseCua()).resolves.toMatchObject({ code: "version-mismatch", daemonRunning: null });
    expect(commands()).toEqual([["cua-driver", "--version"]]);
  });

  it("does not start or describe tools for a stopped daemon", async () => {
    execFile.mockImplementation((_file, args, _options, callback) => {
      const stdout = args[0] === "--version" ? "cua-driver 0.73.7\n" : "Cua Driver daemon is not running\n";
      queueMicrotask(() => callback(null, stdout, ""));
      return cliChild();
    });
    await expect(diagnoseCua()).resolves.toMatchObject({ code: "daemon-stopped", daemonRunning: false });
    expect(commands()).toEqual([["cua-driver", "--version"], ["cua-driver", "status"]]);
  });

  it("does not trust matching version stdout from a failed command", async () => {
    execFile.mockImplementationOnce((_file, _args, _options, callback) => {
      queueMicrotask(() => callback(new Error("non-zero exit"), "cua-driver 0.73.7\n", ""));
      return cliChild();
    });
    await expect(diagnoseCua()).resolves.toMatchObject({ code: "binary-unavailable", version: null });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it("does not accept a running status printed by a failed command", async () => {
    execFile.mockImplementation((_file, args, _options, callback) => {
      queueMicrotask(() => {
        if (args[0] === "--version") callback(null, "cua-driver 0.73.7\n", "");
        else callback(new Error("non-zero exit"), running, "");
      });
      return cliChild();
    });
    await expect(diagnoseCua()).resolves.toMatchObject({ code: "discovery-failed", daemonRunning: null });
    expect(commands()).toEqual([["cua-driver", "--version"], ["cua-driver", "status"]]);
  });

  it("refuses a schema without window ID binding even when the name matches", async () => {
    execFile.mockImplementation((_file, args, _options, callback) => {
      const stdout = args[0] === "--version" ? "cua-driver 0.73.7\n" :
        args[0] === "status" ? running :
          args[1] === "get_window_state" ? describeTool("get_window_state", { pid: "integer", session: "string" }, ["pid"]) :
            descriptions[args[1] ?? ""] ?? "";
      queueMicrotask(() => callback(null, stdout, ""));
      return cliChild();
    });
    await expect(diagnoseCua()).resolves.toMatchObject({
      code: "schema-unsupported",
      advertisedTools: { list_windows: true, get_window_state: false, end_session: true },
    });
  });

  it.each([false, true])("bounds stalled CLI completion under one budget (child exited: %s)", async (exited) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const child = cliChild();
    if (exited) child.exitCode = 0;
    let finish: Callback | undefined;
    execFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === "--version") {
        setTimeout(() => callback(null, "cua-driver 0.73.7\n", ""), 70);
        return cliChild();
      }
      finish = callback;
      return child;
    });
    const diagnosis = diagnoseCua({ timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(101);
    await expect(diagnosis).resolves.toMatchObject({
      verdict: "timed-out", code: "deadline-exceeded", version: "cua-driver 0.73.7", daemonRunning: null,
    });
    finish?.(null, running, "");
    expect(commands()).toEqual([["cua-driver", "--version"], ["cua-driver", "status"]]);
    if (exited) expect(child.kill).not.toHaveBeenCalled();
    else expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
    expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
