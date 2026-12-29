/**
 * The parts of the real transport that a macOS host disagreed with.
 *
 * Each case here was a failure on AE 26.5x89 / macOS 27.0.1 at 12ac059:
 *
 *   - the executable is `Contents/MacOS/After Effects`, and the bundle sits
 *     inside a version directory, so discovery found nothing;
 *   - `tell application "Adobe After Effects"` does not resolve to AE, so
 *     osascript failed to compile, and its stderr was discarded;
 *   - `app.build` is undefined, so `app.info` reported the string "undefined".
 */

import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/admission/gate.js", async (original) => ({
  ...await original<object>(), assertBuiltinHostAdmission: () => {},
}));

import { AeDriver } from "../../../src/driver/core.js";
import { macAppBundle, resolveInstall } from "../../../src/driver/hosts/install-path.js";
import {
  MAX_DIAGNOSTIC_CHARS,
  parsePsProcesses,
  probeMacScriptingPlugin,
  ScriptInvocationTransport,
  summariseProcessOutput,
  type ScriptingPluginState,
} from "../../../src/driver/script-invocation.js";
import { FakeAfterEffectsTransport } from "../../../src/testing/fake-transport.js";
import { TraceRecorder } from "../../../src/trace.js";
import { ALLOWED_SCRIPTING_PERMISSION } from "../../fixtures/scripting-permission.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "a8n-install-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function plist(executable: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "  <key>CFBundleExecutable</key>",
    `  <string>${executable}</string>`,
    "</dict></plist>",
  ].join("\n");
}

/** Lays out an install the way Adobe does on macOS. */
function macInstall(
  name: string,
  options: { executable?: string; plist?: boolean; bundle?: boolean; aerender?: boolean } = {},
): { installDir: string; bundle: string; executable: string } {
  const executableName = options.executable ?? "After Effects";
  const installDir = join(root, name);
  const bundle = join(installDir, `${name}.app`);
  const executable = join(bundle, "Contents", "MacOS", executableName);
  mkdirSync(installDir, { recursive: true });
  if (options.bundle !== false) {
    mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
    writeFileSync(executable, "");
    chmodSync(executable, 0o755);
    if (options.plist !== false) {
      writeFileSync(join(bundle, "Contents", "Info.plist"), plist(executableName));
    }
  }
  if (options.aerender !== false) {
    writeFileSync(join(installDir, "aerender"), "");
  }
  return { installDir, bundle, executable };
}

describe("macOS install discovery", () => {
  it("finds the bundle inside its version directory, by its real executable", () => {
    const install = macInstall("Adobe After Effects 2026");
    expect(resolveInstall("darwin", { root })).toEqual({
      executable: install.executable,
      versionName: "Adobe After Effects 2026.app",
      renderExecutable: join(install.installDir, "aerender"),
    });
  });

  it("uses the executable Info.plist declares", () => {
    const install = macInstall("Adobe After Effects 2027", { executable: "Something Else" });
    expect(resolveInstall("darwin", { root }).executable).toBe(install.executable);
  });

  it("falls back to the known executable name when there is no readable plist", () => {
    const install = macInstall("Adobe After Effects 2026", { plist: false });
    expect(resolveInstall("darwin", { root }).executable).toBe(install.executable);
  });

  it("picks the newest of several installs", () => {
    macInstall("Adobe After Effects 2025");
    const newest = macInstall("Adobe After Effects 2026");
    macInstall("Adobe After Effects 2024");
    expect(resolveInstall("darwin", { root }).executable).toBe(newest.executable);
  });

  it("skips a newer version directory that has no bundle left in it", () => {
    macInstall("Adobe After Effects 2026", { bundle: false });
    const usable = macInstall("Adobe After Effects 2025");
    expect(resolveInstall("darwin", { root }).executable).toBe(usable.executable);
  });

  it("reports nothing installed when no directory holds a bundle", () => {
    macInstall("Adobe After Effects 2026", { bundle: false });
    expect(() => resolveInstall("darwin", { root })).toThrow(/no After Effects installation found/);
  });

  it("accepts installDir as the install directory", () => {
    const install = macInstall("Adobe After Effects 2026");
    expect(resolveInstall("darwin", { installDir: install.installDir }).executable).toBe(
      install.executable,
    );
  });

  it("accepts installDir as the .app bundle", () => {
    const install = macInstall("Adobe After Effects 2026");
    const found = resolveInstall("darwin", { installDir: install.bundle });
    expect(found.executable).toBe(install.executable);
    expect(found.renderExecutable).toBe(join(install.installDir, "aerender"));
  });

  it("rejects an installDir with no bundle", () => {
    expect(() => resolveInstall("darwin", { installDir: join(root, "nothing") })).toThrow(
      /no After Effects installation found/,
    );
  });
});

describe("Windows install discovery is unchanged", () => {
  it("finds Support Files/AfterFX.exe in the newest version directory", () => {
    const supportFiles = join(root, "Adobe After Effects 2026", "Support Files");
    mkdirSync(supportFiles, { recursive: true });
    writeFileSync(join(supportFiles, "AfterFX.exe"), "");
    expect(resolveInstall("win32", { root })).toEqual({
      executable: join(supportFiles, "AfterFX.exe"),
      versionName: "Adobe After Effects 2026",
      renderExecutable: null,
    });
  });
});

describe("addressing the application", () => {
  it("derives the bundle from the executable", () => {
    expect(
      macAppBundle(
        "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
      ),
    ).toBe("/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app");
  });

  it("distinguishes two installs by path", () => {
    const a = macInstall("Adobe After Effects 2025");
    const b = macInstall("Adobe After Effects 2026");
    expect(macAppBundle(a.executable)).toBe(a.bundle);
    expect(macAppBundle(b.executable)).toBe(b.bundle);
  });

  it("returns null for an executable outside a bundle", () => {
    expect(macAppBundle("/usr/local/bin/AfterFX")).toBeNull();
  });
});

describe("launcher diagnostics", () => {
  it("bounds the output it keeps", () => {
    const text = summariseProcessOutput("x".repeat(MAX_DIAGNOSTIC_CHARS + 50), "/fixtures/someone");
    expect(text.startsWith("x".repeat(MAX_DIAGNOSTIC_CHARS))).toBe(true);
    expect(text).toContain("[50 more characters]");
  });

  it("does not carry the home directory", () => {
    expect(summariseProcessOutput("cannot open /fixtures/someone/x.jsx\n", "/fixtures/someone")).toBe(
      "cannot open ~/x.jsx",
    );
  });

  // Runs the real osascript. The target is a bundle that does not exist, so no
  // After Effects is touched; the path carries quotes and spaces to show it is
  // passed as data, never spliced into AppleScript source.
  it.runIf(process.platform === "darwin")(
    "surfaces osascript's own reason, not just the exit code",
    async () => {
      const install = macInstall('Adobe After Effects "quoted" 2026');
      rmSync(install.bundle, { recursive: true, force: true });
      const transport = new ScriptInvocationTransport({
        platform: "darwin",
        macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
        install: { executable: install.executable, versionName: "x", renderExecutable: null },
      });
      const error = await transport.invoke(join(root, "entry.jsx")).then(
        () => null,
        (caught: unknown) => caught as Error & { exitCode?: number; stderr?: string },
      );
      expect(error).not.toBeNull();
      expect(error?.name).toBe("ScriptInvocationError");
      expect(error?.exitCode).toBe(1);
      expect(error?.stderr).toMatch(/-1728/);
      // osascript echoes the application it could not reach in AppleScript's
      // own quoting; the whole path arriving intact is what proves it was
      // passed as data.
      expect(error?.message).toContain('Adobe After Effects \\"quoted\\" 2026.app');
    },
  );
});

describe("app.info", () => {
  async function info(transport: FakeAfterEffectsTransport): Promise<Record<string, unknown>> {
    const driver = new AeDriver({
      transport,
      sessionRoot: root,
      trace: new TraceRecorder({ file: join(root, "trace.jsonl") }),
    });
    await driver.start();
    const result = await driver.call<Record<string, unknown>>("app.info");
    await driver.stop();
    return result;
  }

  it("reports the build from app.buildNumber", async () => {
    const transport = new FakeAfterEffectsTransport();
    transport.app.buildNumber = 89;
    await expect(info(transport)).resolves.toEqual({ version: "26.0.0", build: "89" });
  });

  it("leaves build out rather than reporting the string \"undefined\"", async () => {
    const transport = new FakeAfterEffectsTransport();
    (transport.app as { buildNumber: number | undefined }).buildNumber = undefined;
    const result = await info(transport);
    expect(result).toEqual({ version: "26.0.0" });
    expect(result).not.toHaveProperty("build");
  });
});

describe("scripting file/network permission (issue #188)", () => {
  const install = {
    executable:
      "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
    versionName: "Adobe After Effects 2026.app",
    renderExecutable: null,
  };
  const T0 = Date.parse("2026-10-15T00:00:00Z");
  const blocked = {
    state: "blocked" as const,
    prefsDir: "/fixtures/someone/Library/Preferences/Adobe/After Effects/26.5",
    prefValue: "0",
  };

  it("refuses before starting AE when script writes are provably disabled", async () => {
    let started = false;
    const t = new ScriptInvocationTransport({
      platform: "darwin",
      install,
      now: () => T0,
      processes: () => [],
      launchMacHost: () => {
        started = true;
        return Promise.resolve(42);
      },
      macScriptingPermission: () => blocked,
    });
    const error = await t.launch().then(
      () => null,
      (caught: unknown) => caught as Error,
    );
    expect(error?.name).toBe("ScriptingPermissionError");
    expect(error?.message).toContain("Scripting & Expressions");
    expect(error?.message).toContain(blocked.prefsDir);
    // Nothing was started: the refusal lands before launch side effects.
    expect(started).toBe(false);
    // A retry re-evaluates rather than latching the failed launch.
    await expect(t.launch()).rejects.toThrow(/ScriptingPermissionError|Scripting & Expressions/);
    expect(started).toBe(false);
  });

  it("refuses an adoption too: a running host still cannot write results", async () => {
    const t = new ScriptInvocationTransport({
      platform: "darwin",
      install,
      now: () => T0,
      processes: () => [],
      macScriptingPermission: () => blocked,
      adopt: { pid: 42, startedAt: T0 + 1_000, executable: install.executable },
    });
    await expect(t.launch()).rejects.toThrow(/Scripting & Expressions/);
  });

  it("proceeds when the permission is allowed, unreadable, or unevaluated", async () => {
    for (const permission of [
      null,
      { state: "unreadable" as const, prefsDir: "/p", prefValue: null },
      { state: "allowed" as const, prefsDir: "/p", prefValue: "1" },
    ]) {
      const t = new ScriptInvocationTransport({
        platform: "darwin",
        install,
        now: () => T0,
        processes: () => [],
        launchMacHost: () => Promise.resolve(42),
        macScriptingPermission: () => permission,
      });
      await expect(t.launch()).resolves.toBeUndefined();
    }
  });

  it("is not consulted on Windows", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 7, unref: () => {} });
    queueMicrotask(() => child.emit("spawn"));
    const t = new ScriptInvocationTransport({
      platform: "win32",
      install: {
        executable: "C:\\AE\\Support Files\\AfterFX.exe",
        versionName: "x",
        renderExecutable: null,
      },
      processes: () => {
        throw new Error("must not be consulted");
      },
      macScriptingPermission: () => {
        throw new Error("must not be consulted");
      },
      spawnLauncher: () => child,
    });
    await expect(t.launch()).resolves.toBeUndefined();
  });
});

describe("closing a session", () => {
  // app.quit returns while AE is still shutting down; a launch in that window
  // failed with -609 on a real host. close must outlast the process.
  const executable = "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";
  const install = { executable, versionName: "Adobe After Effects 2026.app", renderExecutable: null };
  const T0 = Date.parse("2026-10-15T00:00:00Z");
  const ae = (pid: number, startedAt = T0 + 1_000) => ({ pid, startedAt, executable });

  /** A transport that launched AE as pid 42, then sees `after` on each later poll. */
  async function ownedTransport(after: Array<ReturnType<typeof ae>[]>, exitTimeoutMs = 60_000) {
    let polls = 0;
    const lists: Array<ReturnType<typeof ae>[]> = [[], [ae(42)], ...after];
    const transport = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      exitTimeoutMs,
      now: () => T0,
      processes: () => lists[Math.min(polls++, lists.length - 1)] as ReturnType<typeof ae>[],
      launchMacHost: () => Promise.resolve(42),
    });
    await transport.launch();
    transport.confirmLaunched();
    return { transport, polls: () => polls };
  }

  it("returns only once the AE process has exited", async () => {
    const { transport, polls } = await ownedTransport([[ae(42)], [ae(42)], []]);
    await transport.close();
    expect(polls()).toBe(5);
  });

  it("says so, without killing anything, when AE does not exit", async () => {
    const { transport } = await ownedTransport([[ae(42)]], 300);
    await expect(transport.close()).rejects.toThrow(/did not exit within 300 ms/);
  });

  it("names the windows still blocking a quit that did not take effect", async () => {
    let polls = 0;
    const lists = [[], [ae(42)]];
    const transport = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      exitTimeoutMs: 300,
      now: () => T0,
      processes: () => lists[Math.min(polls++, lists.length - 1)] as ReturnType<typeof ae>[],
      launchMacHost: () => Promise.resolve(42),
      windowCensus: () => ({
        available: true,
        windows: [
          { pid: 42, owner: "After Effects", layer: 0, onScreen: true, name: "Missing Fonts", bounds: null },
          { pid: 42, owner: "After Effects", layer: 0, onScreen: true, name: "Missing Fonts", bounds: null },
          { pid: 42, owner: "After Effects", layer: 0, onScreen: true, name: "", bounds: null },
          { pid: 7, owner: "Other", layer: 0, onScreen: true, name: "Not ours", bounds: null },
        ],
      }),
    });
    await transport.launch();
    transport.confirmLaunched();
    await expect(transport.close()).rejects.toThrow(/still owns window\(s\): "Missing Fonts"/);
  });

  it("keeps the plain timeout message when the census is unavailable", async () => {
    let polls = 0;
    const lists = [[], [ae(42)]];
    const transport = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      exitTimeoutMs: 300,
      now: () => T0,
      processes: () => lists[Math.min(polls++, lists.length - 1)] as ReturnType<typeof ae>[],
      launchMacHost: () => Promise.resolve(42),
      windowCensus: () => ({ available: false, reason: "no interpreter" }),
    });
    await transport.launch();
    transport.confirmLaunched();
    await expect(transport.close()).rejects.toThrow(
      /^After Effects did not exit within 300 ms of app\.quit; it was left running$/,
    );
  });

  it("does not wait for, or consult, processes on Windows when it owns none", async () => {
    const transport = new ScriptInvocationTransport({
      platform: "win32",
      install: { executable: "C:\\AE\\Support Files\\AfterFX.exe", versionName: "x", renderExecutable: null },
      processes: () => {
        throw new Error("must not be consulted");
      },
    });
    await expect(transport.close()).resolves.toBeUndefined();
  });
});

describe("who owns the After Effects process", () => {
  const executable = "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";
  const install = { executable, versionName: "Adobe After Effects 2026.app", renderExecutable: null };
  const T0 = Date.parse("2026-10-15T00:00:00Z");
  type P = { pid: number; startedAt: number; executable: string };
  const ae = (pid: number, startedAt = T0 + 1_000, exe = executable): P => ({ pid, startedAt, executable: exe });

  function transportSeeing(...lists: P[][]) {
    return transportLaunched(42, ...lists);
  }

  function transportLaunched(launchedPid: number | null, ...lists: P[][]) {
    let i = 0;
    return new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => lists[Math.min(i++, lists.length - 1)] as P[],
      launchMacHost: () => Promise.resolve(launchedPid === null ? undefined : launchedPid),
    });
  }

  it("owns a host that appeared after launch and is the only one", async () => {
    const t = transportSeeing([], [ae(42)], [ae(42)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("owned");
  });

  it("claims the process this run started, and does not quit anything else", async () => {
    const t = transportLaunched(42, [], [ae(42)], [ae(42)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership()).toMatchObject({ kind: "owned" });
    expect(t.hostPid()).toBe(42);
  });

  it("does not claim an After Effects the run did not start", async () => {
    // The run started pid 99, but the only instance is pid 42 — an After
    // Effects the human started after the snapshot. It must not be quit.
    const t = transportLaunched(99, [], [ae(42)], [ae(42)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership()).toMatchObject({ kind: "unknown", code: "A8N-AE-004" });
    expect(t.hostPid()).toBeNull();
  });

  it("claims nothing when the launch recorded no pid", async () => {
    // Without a pid from the start, "the only instance" proves nothing about
    // who started it, so it is not ours to quit.
    const t = transportLaunched(null, [], [ae(42)], [ae(42)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership()).toMatchObject({ kind: "unknown", code: "A8N-AE-004" });
  });

  it("is attached to a host that was already running", async () => {
    const t = transportSeeing([ae(7, T0 - 60_000)], [ae(7, T0 - 60_000)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership()).toMatchObject({ kind: "attached" });
  });

  it("ignores other installs when deciding", async () => {
    const other = executable.replace(/2026/g, "2025");
    const t = transportSeeing([ae(7, T0 - 60_000, other)], [ae(7, T0 - 60_000, other), ae(42)], [ae(7, T0 - 60_000, other), ae(42)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("owned");
  });

  it("re-verifies the owned process on every recoveryTargetPid call", async () => {
    // Ownership was proven once, at confirmLaunched. The pid handed to the
    // GUI fallback is re-proven on every call: while pid 42 is still the
    // same single instance it is returned, and once the pid names a
    // different process (reused pid) nothing is handed out.
    const t = transportSeeing([], [ae(42)], [ae(42)], [ae(42)], [ae(42, T0 + 90_000)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("owned");
    expect(t.recoveryTargetPid()).toBe(42);
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("hands the GUI fallback nothing once a second instance is running", async () => {
    // Two instances of this install in scope: the owned pid can no longer
    // be told apart, so the fallback gets no target even though ownership
    // itself was proven earlier.
    const t = transportSeeing([], [ae(42)], [ae(42)], [ae(42), ae(43)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("owned");
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("hands the GUI fallback nothing when the process list cannot be re-read", async () => {
    let calls = 0;
    const t = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => {
        calls += 1;
        if (calls === 1) {
          return [];
        }
        if (calls === 2) {
          return [ae(42)];
        }
        throw new Error("ps failed");
      },
      launchMacHost: () => Promise.resolve(42),
    });
    await t.launch();
    t.confirmLaunched();
    // The process is still recorded as owned, but it cannot be re-proven:
    // the fallback gets no pid rather than an unverified one.
    expect(t.hostPid()).toBe(42);
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("is unsure when the only host started before launch began", async () => {
    // Someone else started it between the snapshot and the probe.
    const t = transportSeeing([], [ae(42, T0 - 30_000)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership()).toMatchObject({ kind: "unknown", code: "A8N-AE-004" });
  });

  it("stops owning a host whose pid now belongs to a different start", async () => {
    const t = transportSeeing([], [ae(42)], [ae(42, T0 + 90_000)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership()).toMatchObject({ kind: "unknown", code: "A8N-AE-004" });
  });

  it("stops owning once a second instance is running", async () => {
    const t = transportSeeing([], [ae(42)], [ae(42), ae(43)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("unknown");
  });

  it("keeps the ownership it decided when a second driver starts on it", async () => {
    // By the second start the AE this transport launched is running, and a
    // fresh snapshot would call it someone else's.
    const t = transportSeeing([], [ae(42)], [ae(42)], [ae(42)], [ae(42)]);
    await t.launch();
    t.confirmLaunched();
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("owned");
  });

  it("claims nothing on Windows before launch() has recorded a baseline (see windows-ownership.test.ts)", () => {
    const t = new ScriptInvocationTransport({
      platform: "win32",
      install: { executable: "C:\\AE\\Support Files\\AfterFX.exe", versionName: "x", renderExecutable: null },
    });
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("unknown");
  });
});

describe("finding the host before it has answered", () => {
  // On macOS launch() starts After Effects itself, but when a start-up dialog
  // blocks it the readiness probe never answers, so the ownership bookkeeping
  // never runs. The GUI fallback still has to find that process: it is the one
  // this transport started, at the pid launch() recorded.
  const executable = "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";
  const install = { executable, versionName: "Adobe After Effects 2026.app", renderExecutable: null };
  const T0 = Date.parse("2026-10-15T00:00:00Z");
  type P = { pid: number; startedAt: number; executable: string };
  const ae = (pid: number, startedAt = T0 + 1_000, exe = executable): P => ({ pid, startedAt, executable: exe });

  function transportSeeing(...lists: P[][]) {
    return transportLaunched(42, ...lists);
  }

  function transportLaunched(launchedPid: number | null, ...lists: P[][]) {
    let i = 0;
    return new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => lists[Math.min(i++, lists.length - 1)] as P[],
      launchMacHost: () => Promise.resolve(launchedPid === null ? undefined : launchedPid),
    });
  }

  it("finds the host it started even though the probe never answered", async () => {
    const t = transportSeeing([], [ae(42)]);
    await t.launch();
    // No confirmLaunched(): the probe timed out.
    expect(t.hostPid()).toBeNull();
    expect(t.recoveryTargetPid()).toBe(42);
  });

  it("claims nothing when no host appeared at all", async () => {
    const t = transportSeeing([], []);
    await t.launch();
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("claims nothing when two hosts appeared", async () => {
    const t = transportSeeing([], [ae(42), ae(43)]);
    await t.launch();
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("does not hand the GUI fallback a host the run did not start", async () => {
    // The run started pid 99; the only instance is a human's pid 42.
    const t = transportLaunched(99, [], [ae(42)]);
    await t.launch();
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("claims nothing when the launch recorded no pid", async () => {
    const t = transportLaunched(null, [], [ae(42)]);
    await t.launch();
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("stops claiming the pid once it names a different process", async () => {
    const t = transportSeeing([], [ae(42)], [ae(42, T0 + 90_000)]);
    await t.launch();
    // The start time is pinned the first time the pid is seen.
    expect(t.recoveryTargetPid()).toBe(42);
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("does not claim a host that was already running", async () => {
    const t = transportSeeing([ae(7, T0 - 60_000)], [ae(7, T0 - 60_000)]);
    await t.launch();
    expect(t.recoveryTargetPid()).toBeNull();
  });

  it("keeps the ownership rule as it was: quitting still needs the probe's proof", async () => {
    const t = transportSeeing([], [ae(42)]);
    await t.launch();
    // The pid is available for the GUI fallback...
    expect(t.recoveryTargetPid()).toBe(42);
    // ...but nothing is owned yet, so nothing may be quit.
    expect(t.ownership().kind).toBe("unknown");
  });
});

describe("launching through LaunchServices (issue #105)", () => {
  // AE 27.0: a directly spawned After Effects is unknown to LaunchServices
  // for seconds, and the readiness probe's Apple Event — addressed by bundle
  // path — made LaunchServices start a second instance in that gap. The
  // host is now started with `open`, and the pid is learned from the process
  // list. Two same-named processes must still mean "unknown", never a guess.
  const executable =
    "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app/Contents/MacOS/After Effects";
  const bundle = "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app";
  const install = { executable, versionName: "Adobe After Effects 2027.app", renderExecutable: null };
  const T0 = Date.parse("2026-11-15T00:00:00Z");
  type P = { pid: number; startedAt: number; executable: string };
  const ae = (pid: number, startedAt = T0 + 1_000): P => ({ pid, startedAt, executable });

  /**
   * A transport whose `open` records the bundle it was given and whose
   * process list plays back `lists`. `now` advances on every read so the
   * observe deadline is always reached.
   */
  function launchTransport(
    lists: P[][],
    options: { open?: (bundle: string) => Promise<void> } = {},
  ) {
    let i = 0;
    let clock = T0;
    const opened: string[] = [];
    const transport = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => (clock += 50),
      processes: () => lists[Math.min(i++, lists.length - 1)] as P[],
      openMacApp:
        options.open ??
        ((path: string) => {
          opened.push(path);
          return Promise.resolve();
        }),
      macLaunchObserveMs: 2_000,
      macLaunchPollMs: 1,
    });
    return { transport, opened };
  }

  it("asks LaunchServices for the bundle, then owns the single new process", async () => {
    const { transport, opened } = launchTransport([[], [ae(42)], [ae(42)], [ae(42)]]);
    await transport.launch();
    expect(opened).toEqual([bundle]);
    transport.confirmLaunched();
    expect(transport.ownership()).toMatchObject({ kind: "owned" });
    expect(transport.hostPid()).toBe(42);
  });

  it("claims nothing when two same-named processes appear — the #105 state", async () => {
    const { transport } = launchTransport([[], [ae(42), ae(43)], [ae(42), ae(43)]]);
    await transport.launch();
    transport.confirmLaunched();
    expect(transport.ownership()).toMatchObject({ kind: "unknown", code: "A8N-AE-004" });
    expect(transport.hostPid()).toBeNull();
  });

  it("claims nothing when no new process appears in time", async () => {
    const { transport } = launchTransport([[], []]);
    await transport.launch();
    transport.confirmLaunched();
    expect(transport.ownership().kind).toBe("unknown");
  });

  it("does not pick between candidates while the list is still empty", async () => {
    // The process appears only on a later poll; the pid is still learned.
    const { transport } = launchTransport([[], [], [ae(42)], [ae(42)]]);
    await transport.launch();
    transport.confirmLaunched();
    expect(transport.ownership().kind).toBe("owned");
    expect(transport.hostPid()).toBe(42);
  });

  it("surfaces an open failure instead of falling back to a bare spawn", async () => {
    const { transport } = launchTransport([[], []], {
      open: () => Promise.reject(new Error("LaunchServices refused")),
    });
    await expect(transport.launch()).rejects.toThrow("LaunchServices refused");
  });

  it("refuses an executable that is not inside an .app bundle", async () => {
    const bare = { ...install, executable: "/usr/local/bin/AfterFX" };
    let clock = T0;
    const transport = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install: bare,
      now: () => (clock += 50),
      processes: () => [] as P[],
      openMacApp: () => Promise.resolve(),
      macLaunchPollMs: 1,
    });
    await expect(transport.launch()).rejects.toThrow(/not inside an \.app bundle/);
  });
});

describe("the host a failed launch left behind", () => {
  // The readiness probe was denied (Apple Events -1743) after AE was started.
  // The process is still running and cannot be quit — ownership was never
  // proven — but the run must be able to say which process it left.
  const executable = "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects";
  const install = { executable, versionName: "Adobe After Effects 2026.app", renderExecutable: null };
  const T0 = Date.parse("2026-10-15T00:00:00Z");
  type P = { pid: number; startedAt: number; executable: string };
  const ae = (pid: number, startedAt = T0 + 1_000, exe = executable): P => ({ pid, startedAt, executable: exe });

  function transportLaunched(launchedPid: number | null, ...lists: Array<P[] | "throw">) {
    let i = 0;
    return new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => {
        const entry = lists[Math.min(i++, lists.length - 1)];
        if (entry === "throw") {
          throw new Error("ps failed: Operation not permitted");
        }
        return entry as P[];
      },
      launchMacHost: () => Promise.resolve(launchedPid === null ? undefined : launchedPid),
    });
  }

  it("reports the process it started, with the start time the process list gave it", async () => {
    const t = transportLaunched(42, [], [ae(42)]);
    await t.launch();
    expect(t.pendingLaunch()).toMatchObject({
      pid: 42,
      startedAt: T0 + 1_000,
      executable,
      presentAtLastLookup: true,
    });
    // The session is named as well, so a human knows where to look.
    expect(t.pendingLaunch()?.session?.uid).toBe(
      typeof process.getuid === "function" ? process.getuid() : -1,
    );
  });

  it("keeps the pid but no guessed start time when the process list cannot be read", async () => {
    const t = transportLaunched(42, [], "throw");
    await t.launch();
    expect(t.pendingLaunch()).toMatchObject({
      pid: 42,
      startedAt: null,
      presentAtLastLookup: false,
    });
  });

  it("reports the pinned start time, and no match, once the pid names a different process", async () => {
    const t = transportLaunched(42, [], [ae(42)], [ae(42, T0 + 90_000)]);
    await t.launch();
    expect(t.pendingLaunch()?.startedAt).toBe(T0 + 1_000);

    // pid 42 now belongs to a process that started much later: the AE this
    // session started is gone, and the pin is what says so.
    expect(t.pendingLaunch()).toMatchObject({
      pid: 42,
      startedAt: T0 + 1_000,
      presentAtLastLookup: false,
    });
  });

  it("reports nothing once the probe has proven ownership", async () => {
    const t = transportLaunched(42, [], [ae(42)], [ae(42)]);
    await t.launch();
    t.confirmLaunched();
    expect(t.ownership().kind).toBe("owned");
    expect(t.pendingLaunch()).toBeNull();
  });

  it("reports nothing for a host that was already running", async () => {
    const t = transportLaunched(42, [ae(7, T0 - 60_000)]);
    await t.launch();
    // No process was started by this session, so there is none to report.
    expect(t.pendingLaunch()).toBeNull();
  });

  it("reports nothing when the launch recorded no pid", async () => {
    const t = transportLaunched(null, [], [ae(42)]);
    await t.launch();
    expect(t.pendingLaunch()).toBeNull();
  });
});

describe("the process listing", () => {
  /**
   * Measured on 2026-11-03: `ps` formats `lstart` in the login user's locale,
   * and the test session runs in Japanese. Every line failed the English
   * pattern, so the listing was empty — which reads as "After Effects is not
   * running". `ownership()` said `unknown` for the host the session had just
   * launched, and `close()` refused to quit it.
   */
  it("parses the English listing", () => {
    const rows = parsePsProcesses(
      "63293   502 Tue Nov  3 11:29:17 2026     /Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects\n",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.pid).toBe(63293);
    expect(rows[0]?.uid).toBe(502);
    expect(rows[0]?.executable).toBe(
      "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
    );
  });

  it("does not accept a localized date as a process", () => {
    // The fix is to force LC_ALL=C, not to parse this. If a caller ever gets
    // a localized listing here, an empty result is the safe answer: the
    // transport then claims nothing rather than claiming the wrong process.
    const rows = parsePsProcesses(
      "63293   502 火 11/ 3 11:29:17 2026     /Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects\n",
    );
    expect(rows).toHaveLength(0);
  });
});

describe("session re-proof before an Apple Event (issue #59)", () => {
  const install = {
    executable:
      "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
    versionName: "Adobe After Effects 2026.app",
    renderExecutable: null,
  };
  // A uid no real account owns: the proof checks never reach process
  // listing or session entry, so nothing real is touched.
  const FOREIGN = { uid: 4_000_000_000, username: "ae-test", asid: 777, kind: "Aqua" as const };

  function foreignTransport(
    reads: ReadonlyArray<typeof FOREIGN | null>,
    console: () => number,
  ) {
    let index = 0;
    return new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      sessionUid: FOREIGN.uid,
      readTargetSession: () => reads[Math.min(index++, reads.length - 1)] ?? null,
      consoleUid: console,
    });
  }

  it("refuses when the target's asid changed since the session was proven", async () => {
    const t = foreignTransport([FOREIGN, { ...FOREIGN, asid: 778 }], () => 1);
    await expect(t.invoke(join(root, "entry.jsx"))).rejects.toThrow(/no longer holds/);
  });

  it("refuses when the target's session ended", async () => {
    const t = foreignTransport([FOREIGN, null], () => 1);
    await expect(t.invoke(join(root, "entry.jsx"))).rejects.toThrow(/no login session/);
  });

  it("refuses when the target became the console session", async () => {
    let console = 1;
    const t = foreignTransport([FOREIGN, FOREIGN], () => console);
    // First read (construction) sees a non-console owner; by invoke time a
    // fast user switch has made the target the console session.
    console = FOREIGN.uid;
    await expect(t.invoke(join(root, "entry.jsx"))).rejects.toThrow(/console session/);
  });

  it("refuses when the console owner cannot be read for a cross-user target", async () => {
    const t = foreignTransport([FOREIGN, FOREIGN], () => -1);
    await expect(t.invoke(join(root, "entry.jsx"))).rejects.toThrow(/console owner could not be read/);
  });

  it.runIf(process.platform === "darwin")(
    "still sends for the caller's own unchanged session",
    async () => {
      // The positive control: an unchanged proof must reach osascript. The
      // bundle does not exist, so the send fails with osascript's own error —
      // ScriptInvocationError, not the session refusal.
      const { currentSession } = await import("../../../src/driver/runtime/mac-session.js");
      const t = new ScriptInvocationTransport({
        platform: "darwin",
        macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
        install,
        readTargetSession: () => currentSession(),
      });
      const outcome = await t.invoke(join(root, "entry.jsx")).then(
        () => "sent" as const,
        (caught: unknown) => caught as Error,
      );
      // Whatever osascript answered — the bundle does not exist — the send
      // must have got past the session proof: never a MacSessionError.
      expect(outcome === "sent" || outcome.name !== "MacSessionError").toBe(true);
    },
    30_000,
  );
});

describe("launch-side AppStates sweep (#477)", () => {
  const executable =
    "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app/Contents/MacOS/Adobe After Effects 2027";
  const install = {
    executable,
    versionName: "Adobe After Effects 2027.app",
    renderExecutable: null,
  };
  const T0 = Date.parse("2026-11-30T00:00:00Z");

  it("runs the sweep after the census and before the host is started", async () => {
    const order: string[] = [];
    const t = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => [],
      sweepAppStates: () => {
        order.push("sweep");
        return Promise.resolve(["removed stale app-state session record g-1"]);
      },
      launchMacHost: () => {
        order.push("launch");
        return Promise.resolve(42);
      },
    });
    await t.launch();
    expect(order).toEqual(["sweep", "launch"]);
    expect(t.appStateSweepLines()).toEqual([
      "removed stale app-state session record g-1",
    ]);
    const phases = t.launchPhases().map((p) => p.stepId);
    expect(phases).toContain("spawn.app-state-sweep");
    expect(phases.indexOf("spawn.app-state-sweep")).toBeLessThan(
      phases.indexOf("spawn.process-start"),
    );
  });

  it("runs the sweep even when an instance is already running", async () => {
    let swept = false;
    const t = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => [{ pid: 42, startedAt: T0 + 1_000, executable }],
      sweepAppStates: () => {
        swept = true;
        return Promise.resolve([]);
      },
      launchMacHost: () => Promise.reject(new Error("must not start a second host")),
    });
    await t.launch();
    expect(swept).toBe(true);
  });

  it("keeps a sweep failure as audit evidence — the launch still proceeds", async () => {
    const t = new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      processes: () => [],
      sweepAppStates: () => Promise.reject(new Error("defaults export exploded")),
      launchMacHost: () => Promise.resolve(42),
    });
    await expect(t.launch()).resolves.toBeUndefined();
    expect(t.appStateSweepLines()).toEqual([
      "app-state sweep failed: defaults export exploded",
    ]);
  });

  it("is not consulted on Windows", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 7, unref: () => {} });
    queueMicrotask(() => child.emit("spawn"));
    let swept = false;
    const t = new ScriptInvocationTransport({
      platform: "win32",
      install: {
        executable: "C:\\AE\\Support Files\\AfterFX.exe",
        versionName: "x",
        renderExecutable: null,
      },
      processes: () => {
        throw new Error("must not be consulted");
      },
      sweepAppStates: () => {
        swept = true;
        return Promise.resolve([]);
      },
      spawnLauncher: () => child,
    });
    await expect(t.launch()).resolves.toBeUndefined();
    expect(swept).toBe(false);
  });

  it("is not consulted for attach-only or adopt launches", async () => {
    for (const mode of [
      { attach: {} },
      { adopt: { pid: 42, startedAt: T0 + 1_000, executable } },
    ] as const) {
      let swept = false;
      const t = new ScriptInvocationTransport({
        platform: "darwin",
        macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
        install,
        now: () => T0,
        processes: () => [{ pid: 42, startedAt: T0 + 1_000, executable }],
        sweepAppStates: () => {
          swept = true;
          return Promise.resolve([]);
        },
        ...mode,
      });
      await t.launch();
      expect(swept).toBe(false);
    }
  });
});

describe("macOS scriptability gate (issue #485)", () => {
  const executable =
    "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app/Contents/MacOS/Adobe After Effects 2027";
  const install = {
    executable,
    versionName: "Adobe After Effects 2027.app",
    renderExecutable: null,
  };
  const T0 = Date.parse("2026-11-30T00:00:00Z");
  type P = { pid: number; startedAt: number; executable: string };
  const ae = (pid: number, startedAt = T0 + 1_000): P => ({ pid, startedAt, executable });

  /** A scripted `scriptingPluginState`: answers `states` in order, repeating the last. */
  function scriptedStates(states: readonly ScriptingPluginState[]) {
    const seen: number[] = [];
    let i = 0;
    const fn = (pid: number): ScriptingPluginState => {
      seen.push(pid);
      return states[Math.min(i++, states.length - 1)] as ScriptingPluginState;
    };
    return { fn, seen };
  }

  function gatedTransport(options: {
    states?: (pid: number) => ScriptingPluginState;
    processes?: () => readonly P[];
    launchMacHost?: () => Promise<number | undefined>;
    adopt?: { pid: number; startedAt: number | null; executable: string };
    readyPollMs?: number;
  }): ScriptInvocationTransport {
    return new ScriptInvocationTransport({
      platform: "darwin",
      macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
      install,
      now: () => T0,
      readyPollMs: options.readyPollMs ?? 5,
      ...(options.processes === undefined ? {} : { processes: options.processes }),
      ...(options.launchMacHost === undefined ? {} : { launchMacHost: options.launchMacHost }),
      ...(options.adopt === undefined ? {} : { adopt: options.adopt }),
      ...(options.states === undefined ? {} : { scriptingPluginState: options.states }),
    });
  }

  it("waits for the scripting plugin image before reporting scriptable", async () => {
    const { fn, seen } = scriptedStates(["not-loaded", "not-loaded", "loaded", "loaded"]);
    let spawned = false;
    const t = gatedTransport({
      states: fn,
      processes: () => (spawned ? [ae(42)] : []),
      launchMacHost: () => {
        spawned = true;
        return Promise.resolve(42);
      },
    });
    await t.launch();
    await expect(t.awaitScriptable(5_000)).resolves.toBe(true);
    // The probe ran against the pid this session started, more than once:
    // "loaded" only counts after consecutive confirmations.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every((pid) => pid === 42)).toBe(true);
  });

  it("fails the wait when an inspectable host never loads the plugin", async () => {
    const { fn, seen } = scriptedStates(["not-loaded"]);
    let spawned = false;
    const t = gatedTransport({
      states: fn,
      processes: () => (spawned ? [ae(42)] : []),
      launchMacHost: () => {
        spawned = true;
        return Promise.resolve(42);
      },
    });
    await t.launch();
    await expect(t.awaitScriptable(120)).resolves.toBe(false);
    expect(seen.length).toBeGreaterThan(3);
  });

  it("a single loaded sighting is not enough — the streak must hold", async () => {
    const { fn } = scriptedStates(["loaded", "not-loaded", "loaded", "loaded"]);
    let spawned = false;
    const t = gatedTransport({
      states: fn,
      processes: () => (spawned ? [ae(42)] : []),
      launchMacHost: () => {
        spawned = true;
        return Promise.resolve(42);
      },
    });
    await t.launch();
    await expect(t.awaitScriptable(5_000)).resolves.toBe(true);
  });

  it("proceeds after a bounded grace when the process cannot be inspected", async () => {
    const { fn, seen } = scriptedStates(["unknown"]);
    let spawned = false;
    const t = gatedTransport({
      states: fn,
      processes: () => (spawned ? [ae(42)] : []),
      launchMacHost: () => {
        spawned = true;
        return Promise.resolve(42);
      },
    });
    await t.launch();
    // timeoutMs 400 → unknown grace is 200 ms; the wait must outlast it.
    await expect(t.awaitScriptable(400)).resolves.toBe(true);
    expect(seen.length).toBeGreaterThan(3);
  });

  it("treats a probe that throws as unknown, never as not-loaded", async () => {
    const t = gatedTransport({
      states: () => {
        throw new Error("vmmap exploded");
      },
      processes: () => [ae(42)],
      adopt: { pid: 42, startedAt: T0 + 1_000, executable },
    });
    await t.launch();
    await expect(t.awaitScriptable(400)).resolves.toBe(true);
  });

  it("never consults the probe when no target pid can be named", async () => {
    const { fn, seen } = scriptedStates(["loaded"]);
    const t = gatedTransport({
      states: fn,
      processes: () => [],
    });
    await expect(t.awaitScriptable(400)).resolves.toBe(true);
    expect(seen).toEqual([]);
  });

  it("never consults the probe when the target is ambiguous", async () => {
    const { fn, seen } = scriptedStates(["loaded"]);
    const t = gatedTransport({
      states: fn,
      processes: () => [ae(42), ae(43, T0 + 2_000)],
    });
    await expect(t.awaitScriptable(400)).resolves.toBe(true);
    expect(seen).toEqual([]);
  });

  it("probes the adopted process an adopt launch selected", async () => {
    const { fn, seen } = scriptedStates(["loaded", "loaded"]);
    const t = gatedTransport({
      states: fn,
      processes: () => [ae(42)],
      adopt: { pid: 42, startedAt: T0 + 1_000, executable },
    });
    await t.launch();
    await expect(t.awaitScriptable(5_000)).resolves.toBe(true);
    expect(seen).toEqual([42, 42]);
  });

  it("fails the wait when the spawned pid leaves the census — gone is proven, not guessed (#648)", async () => {
    const { fn, seen } = scriptedStates(["loaded"]);
    // launch() records pid 42, but the census never lists it again: the
    // spawned host is provably gone, so the wait ends immediately rather
    // than degrading through the unknown grace — and the probe still
    // never inspects a pid the census no longer attributes to this
    // install, so it cannot answer for a stranger.
    const t = gatedTransport({
      states: fn,
      processes: () => [],
      launchMacHost: () => Promise.resolve(42),
    });
    await t.launch();
    await expect(t.awaitScriptable(400)).resolves.toBe(false);
    expect(seen).toEqual([]);
  });
});

describe("probeMacScriptingPlugin", () => {
  it.runIf(process.platform === "darwin")(
    "answers not-loaded for a live process without the plugin image",
    async () => {
      await expect(probeMacScriptingPlugin(process.pid)).resolves.toBe("not-loaded");
    },
    30_000,
  );

  it.runIf(process.platform === "darwin")(
    "answers unknown for a pid that cannot be inspected",
    async () => {
      await expect(probeMacScriptingPlugin(999_999)).resolves.toBe("unknown");
    },
    30_000,
  );
});

describe("host attestation platform (#702)", () => {
  const install = {
    executable: "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
    versionName: "Adobe After Effects 2026.app",
    renderExecutable: null,
  };

  it("reports the transport's platform seam as the host os, not the controller's", () => {
    // The capability handshake branches on this os; a seammed transport
    // must attest the host it describes. On a darwin controller a
    // win32-seamed transport reporting "darwin" would hand Windows-only
    // callers macOS capabilities — the same controller/host confusion
    // #701 fixed for recovery wiring.
    for (const platform of ["darwin", "win32"] as const) {
      const t = new ScriptInvocationTransport({
        platform,
        macScriptingPermission: () => ALLOWED_SCRIPTING_PERMISSION,
        install,
        processes: () => [],
      });
      expect(t.platform).toBe(platform);
      expect(t.attestation().platform?.os).toBe(platform);
    }
  });
});
