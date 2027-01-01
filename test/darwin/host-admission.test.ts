import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { platform as filesystemPlatform } from "node:process";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDispatcherCommand } from "../../src/cli/dispatcher.js";
import { DispatcherTransport } from "../../src/driver/dispatch/dispatcher-transport.js";
import { resolveInstall } from "../../src/driver/hosts/install-path.js";
import { ScriptInvocationTransport } from "../../src/driver/script-invocation.js";
import { AfterEffects } from "../../src/index.js";
import {
  createFakeDispatcherChannel,
  createFakeGlobals,
  FakeAfterEffectsTransport,
  FakeApplication,
  runHostScript,
} from "../../src/testing/index.js";

vi.mock("../../src/driver/hosts/install-path.js", async (original) => ({
  ...await original<object>(),
  resolveInstall: vi.fn(() => { throw new Error("inert transport-construction sentinel"); }),
}));

vi.mock("../../src/driver/runtime/mac-session.js", async (original) => ({
  ...await original<object>(),
  currentSession: vi.fn(() => { throw new Error("unexpected native session census"); }),
  listAppInstances: vi.fn(() => { throw new Error("unexpected native app census"); }),
}));

vi.mock("node:child_process", async (original) => ({
  ...await original<object>(),
  execFileSync: vi.fn((file: string, args: readonly string[]) => {
    if (file !== "icacls") throw new Error(`unexpected subprocess: ${file}`);
    return `${args[0] ?? ""} BUILTIN\\Administrators:(F)\r\n`;
  }),
}));

const fakeHostScript = fileURLToPath(new URL("../../host/a8n.js", import.meta.url));

describe.each([
  { platform: "darwin", otherPlatform: "win32", reason: "ADR-0012", platformReason: "macOS:" },
  { platform: "win32", otherPlatform: "darwin", reason: "#721", platformReason: "Windows:" },
] as const)("public $platform host admission", ({ platform, otherPlatform, reason, platformReason }) => {
  const refusal = {
    name: "RouteAdmissionError",
    routeId: "ae-bridge-real-host",
    reason: expect.stringContaining(platformReason),
    recovery: { delivery: "not-sent", state: "not-required", reentry: "blocked" },
  };
  let root: string;
  let sessionRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "a8n-admission-"));
    sessionRoot = join(root, "session");
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }) as NodeJS.Process);
    vi.mocked(resolveInstall).mockClear();
    vi.mocked(execFileSync).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses default launch, attach, resume, rebuild and terminate before native or session I/O", async () => {
    await expect(AfterEffects.launch({ sessionRoot })).rejects.toMatchObject(refusal);
    await expect(AfterEffects.attach({ sessionRoot })).rejects.toMatchObject(refusal);
    await expect(AfterEffects.resume({ sessionRoot })).rejects.toMatchObject(refusal);
    await expect(AfterEffects.rebuild({ sessionRoot })).rejects.toMatchObject(refusal);
    await expect(AfterEffects.terminate({ sessionRoot, permit: "terminate-owned-host" })).rejects.toMatchObject(refusal);
    expect(resolveInstall).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses named, configured and supplied dispatcher transports without touching the channel", async () => {
    const channelDir = join(root, "channel");
    const prepare = vi.spyOn(DispatcherTransport.prototype, "prepare").mockRejectedValue(new Error("inert dispatcher sentinel"));
    for (const transport of [
      "in-ae-dispatcher",
      { kind: "in-ae-dispatcher", channelDir },
      new DispatcherTransport({ channelDir, platform: otherPlatform }),
    ] as const) {
      await expect(AfterEffects.launch({ sessionRoot, transport })).rejects.toMatchObject(refusal);
      await expect(AfterEffects.attach({ sessionRoot, transport })).rejects.toMatchObject(refusal);
    }
    expect(prepare).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });

  it("blocks low-level script construction and dispatcher enqueue and preparation even with an alternate platform", async () => {
    expect(() => new ScriptInvocationTransport({ platform: otherPlatform, processes: () => [] })).toThrow(reason);
    expect(resolveInstall).not.toHaveBeenCalled();
    const transport = new DispatcherTransport({ channelDir: join(root, "channel"), platform: otherPlatform });
    await expect(transport.invoke(join(root, "unused.jsx"))).rejects.toMatchObject(refusal);
    await expect(transport.launch()).rejects.toMatchObject(refusal);
    expect(readdirSync(root)).toEqual([]);
  });

  it("blocks the dispatcher CLI prepare without creating its channel", async () => {
    const out = vi.fn();
    const result = await runDispatcherCommand(["prepare", "--json", "--channel-dir", join(root, "channel")], {
      writeOut: out,
      writeErr: out,
    });
    expect(result.exitCode).not.toBe(0);
    expect(out).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(readdirSync(root)).toEqual([]);
  });

  it("continues to run a caller-supplied fake host", async () => {
    const ae = await AfterEffects.launch({ sessionRoot, transport: new FakeAfterEffectsTransport() });
    await expect(ae.version()).resolves.toEqual(expect.any(String));
    await expect(ae.close()).resolves.toMatchObject({ quit: true });
    expect(resolveInstall).not.toHaveBeenCalled();
  });

  it("only lets a factory connection reach its fixed fake peer, with no census or Startup access", async () => {
    const privateChannel = createFakeDispatcherChannel();
    const foreignDir = join(root, "existing");
    mkdirSync(foreignDir);
    const extraFields = { channelDir: foreignDir, platform: otherPlatform };
    const transport = privateChannel.connect({
      ...extraFields, hostScriptPath: fakeHostScript, heartbeatStaleMs: 10_000,
    });
    try {
      Object.defineProperty(transport, "inboxDir", { get: () => foreignDir });
      Object.defineProperty(transport, "activateScriptPath", { get: () => join(foreignDir, "activate.jsx") });
      const normal = new DispatcherTransport({ channelDir: privateChannel.channelDir, platform: otherPlatform });
      await expect(normal.prepare()).rejects.toMatchObject(refusal);
      await expect(AfterEffects.launch({ sessionRoot, transport: normal })).rejects.toMatchObject(refusal);
      await expect(transport.prepareActivationScript()).rejects.toMatchObject(refusal);
      await expect(transport.installStartupScript({ aeVersion: "26.0" })).rejects.toMatchObject(refusal);
      expect(() => transport.uninstallStartupScript({ aeVersion: "26.0" })).toThrow(reason);
      await transport.prepare();
      if (filesystemPlatform === "win32") {
        expect(execFileSync).toHaveBeenCalledWith("icacls", [privateChannel.channelDir], expect.anything());
      } else {
        expect(execFileSync).not.toHaveBeenCalled();
      }

      const engineGlobal: Record<string, unknown> = {};
      const app = new FakeApplication();
      const activation = join(privateChannel.channelDir, "activate.jsx");
      expect(runHostScript(activation, createFakeGlobals(app), { engineGlobal }).success).toBe(true);
      const tick = engineGlobal["__a8nDispatcherTick"] as (() => void) | undefined;
      if (typeof tick !== "function") throw new Error("fake dispatcher did not start");
      const timer = setInterval(() => { tick(); }, 25);
      try {
        const ae = await AfterEffects.launch({ sessionRoot, transport });
        await expect(ae.version()).resolves.toBe(app.version);
        await expect(ae.close()).resolves.toMatchObject({ quit: false });
        expect(app.quitCount).toBe(0);
      } finally {
        clearInterval(timer);
        await transport.close();
      }
      expect(readdirSync(foreignDir)).toEqual([]);
    } finally {
      await privateChannel.dispose();
    }
    expect(() => readdirSync(dirname(privateChannel.channelDir))).toThrow();
  });

  it.each(["replacement", "link"])("refuses a fake channel %s before touching it", async (kind) => {
    const { channelDir, connect, dispose } = createFakeDispatcherChannel();
    try {
      const options = { hostScriptPath: fakeHostScript, heartbeatStaleMs: 10_000 };
      const transport = connect(options);
      await transport.prepare();
      const foreignDir = join(root, "foreign");
      mkdirSync(foreignDir);
      const sentinel = join(foreignDir, "a8n.js");
      writeFileSync(sentinel, "not ours");
      renameSync(channelDir, join(dirname(channelDir), "original"));
      if (kind === "link") symlinkSync(foreignDir, channelDir, "junction");
      else mkdirSync(channelDir);
      expect(() => connect(options)).toThrow("private fake dispatcher directory was replaced");
      await expect(transport.prepare()).rejects.toThrow("private fake dispatcher directory was replaced");
      await expect(transport.invoke(join(root, "unused.jsx"))).rejects.toThrow("private fake dispatcher directory was replaced");
      await expect(dispose()).rejects.toThrow("private fake dispatcher directory was replaced");
      expect(readFileSync(sentinel, "utf-8")).toBe("not ours");
    } finally {
      rmSync(dirname(channelDir), { recursive: true, force: true });
    }
  });
});
