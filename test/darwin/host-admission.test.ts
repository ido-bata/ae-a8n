import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDispatcherCommand } from "../../src/cli/dispatcher.js";
import { DispatcherTransport } from "../../src/driver/dispatch/dispatcher-transport.js";
import { resolveInstall } from "../../src/driver/hosts/install-path.js";
import { ScriptInvocationTransport } from "../../src/driver/script-invocation.js";
import { AfterEffects } from "../../src/index.js";
import { FakeAfterEffectsTransport } from "../../src/testing/index.js";

vi.mock("../../src/driver/hosts/install-path.js", async (original) => ({
  ...await original<object>(),
  resolveInstall: vi.fn(() => { throw new Error("inert transport-construction sentinel"); }),
}));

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
});
