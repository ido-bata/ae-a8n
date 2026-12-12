/**
 * Cua Driver client/discovery contract tests (#637, B04).
 *
 * `probeCuaDriver` and `CuaCliClient` run against a scripted
 * `execFile` — no real `cua-driver` binary is required or touched.
 * These tests pin the honesty contract: a missing binary is
 * `available:false`, partial answers stay `null` rather than guessed,
 * and unparseable driver output is preserved as evidence instead of
 * crashing the caller.
 */

import { describe, expect, it } from "vitest";

import { CuaCliClient, probeCuaDriver } from "../../src/cua/client.js";

type ExecResult = { stdout: string; stderr: string };

/** Scripted execFile: argv-pattern → result or thrown error. */
function fakeExec(
  script: (argv: string[]) => ExecResult | Error,
): {
  exec: (
    file: string,
    args: readonly string[],
    options: unknown,
  ) => Promise<ExecResult>;
  seen: { file: string; args: readonly string[] }[];
} {
  const seen: { file: string; args: readonly string[] }[] = [];
  return {
    seen,
    exec: (file, args) => {
      seen.push({ file, args: [...args] });
      const outcome = script([...args]);
      if (outcome instanceof Error) {
        return Promise.reject(outcome);
      }
      return Promise.resolve(outcome);
    },
  };
}

describe("probeCuaDriver", () => {
  it("reports available:false when the binary cannot run", async () => {
    const { exec } = fakeExec(() => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    const discovery = await probeCuaDriver({ bin: "cua-driver", exec });
    expect(discovery.available).toBe(false);
    expect(discovery.version).toBeNull();
    expect(discovery.detail).toContain("ENOENT");
  });

  it("reads version, daemon liveness and TCC grants independently", async () => {
    const { exec, seen } = fakeExec((argv) => {
      if (argv[0] === "--version") return { stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (argv[0] === "status") {
        return { stdout: JSON.stringify({ daemon_running: true }), stderr: "" };
      }
      if (argv[0] === "permissions") {
        return {
          stdout: JSON.stringify({ accessibility: true, screen_recording: false }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });
    const discovery = await probeCuaDriver({ bin: "cua-driver", exec });
    expect(discovery).toMatchObject({
      available: true,
      version: "cua-driver 0.73.7",
      daemonRunning: true,
      accessibility: true,
      screenRecording: false,
      detail: null,
    });
    expect(seen.map((call) => call.args[0])).toEqual(["--version", "status", "permissions"]);
  });

  it("leaves unanswerable fields null instead of guessing", async () => {
    const { exec } = fakeExec((argv) => {
      if (argv[0] === "--version") return { stdout: "cua-driver 0.73.7\n", stderr: "" };
      if (argv[0] === "status") return { stdout: "not json", stderr: "" };
      return Object.assign(new Error("no perms"), { code: 1 });
    });
    const discovery = await probeCuaDriver({ bin: "cua-driver", exec });
    expect(discovery.available).toBe(true);
    expect(discovery.daemonRunning).toBeNull();
    expect(discovery.accessibility).toBeNull();
    expect(discovery.screenRecording).toBeNull();
  });
});

describe("CuaCliClient", () => {
  it("invokes `cua-driver call <tool> <json>` and parses stdout JSON", async () => {
    const { exec, seen } = fakeExec(() => ({
      stdout: JSON.stringify({ structuredContent: { effect: "confirmed" } }),
      stderr: "",
    }));
    const client = new CuaCliClient({ bin: "cua-driver", exec });
    const result = await client.call("click", { pid: 1, element_token: "s:1" });
    expect(result).toEqual({
      ok: true,
      structured: { structuredContent: { effect: "confirmed" } },
    });
    expect(seen[0]?.file).toBe("cua-driver");
    expect(seen[0]?.args.slice(0, 2)).toEqual(["call", "click"]);
    expect(JSON.parse(String(seen[0]?.args[2]))).toEqual({
      pid: 1,
      element_token: "s:1",
    });
  });

  it("forwards the socket override before the tool name", async () => {
    const { exec, seen } = fakeExec(() => ({ stdout: "{}", stderr: "" }));
    const client = new CuaCliClient({ bin: "cua-driver", socket: "/tmp/cua.sock", exec });
    await client.call("list_windows", {});
    expect(seen[0]?.args).toEqual(["call", "--socket", "/tmp/cua.sock", "list_windows", "{}"]);
  });

  it("maps spawn failure to a transport error result, not a throw", async () => {
    const { exec } = fakeExec(() => Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    const client = new CuaCliClient({ bin: "cua-driver", exec });
    const result = await client.call("list_windows", {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.transport).toBe(true);
      expect(result.error.code).toBe("ENOENT");
    }
  });

  it("preserves unparseable driver output as evidence", async () => {
    const { exec } = fakeExec(() => ({ stdout: "daemon warning\n{not json", stderr: "" }));
    const client = new CuaCliClient({ bin: "cua-driver", exec });
    const result = await client.call("list_windows", {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.structured).toEqual({ unparsed: "daemon warning\n{not json" });
    }
  });
});
