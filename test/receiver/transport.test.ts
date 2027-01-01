/**
 * Contract tests for the opt-in in-AE receiver transport (#728).
 *
 * Two peers are exercised, both fake:
 *
 * - `InAeReceiverTransport` itself, against hand-written channel files —
 *   the Node side of the contract (prepare, privacy, one-in-flight,
 *   stale-generation and revocation refusal).
 * - A Node-side stand-in for the C++ plug-in: it writes the heartbeat
 *   `state.json`, claims `inbox/*.job.json` in the plug-in's order
 *   (verdict first, job file second), and runs the claimed entry script
 *   through the in-repo ES3 runtime against `FakeApplication` — the same
 *   thing `AEGP_ExecuteScript` does inside a real After Effects. The real
 *   `host/a8n.js` is what answers every request.
 *
 * Nothing here touches a real After Effects and nothing here executes
 * native code: the plug-in binary's own claim path is `implemented`
 * evidence until a real-AE session (see specs/in-ae-receiver.md).
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/admission/gate.js", async (original) => ({
  ...await original<object>(), assertBuiltinHostAdmission: () => {},
}));
vi.mock("../../src/driver/runtime/mac-session.js", async (original) => ({
  ...await original<object>(),
  currentSession: () => ({ uid: -1, username: "fake", asid: null, kind: "none" }),
}));

import { AfterEffects } from "../../src/index.js";
import { HostUnavailableError } from "../../src/driver/core.js";
import { AeDriver } from "../../src/driver/core.js";
import { ScriptNotSentError } from "../../src/driver/transport.js";
import { InAeReceiverTransport } from "../../src/driver/receiver/transport.js";
import type { HostProcess } from "../../src/driver/hosts/host-processes.js";
import { canonicalWindowsPath } from "./windows-path.js";
import {
  defaultReceiverChannelDir,
  prepareReceiverChannel,
  readReceiverChannelMeta,
  readReceiverHeartbeat,
} from "../../src/driver/receiver/channel.js";
import { stageHostScript, writeBootstrapScript } from "../../src/driver/bootstrap.js";
import { TraceRecorder } from "../../src/trace.js";
import { runHostScript } from "../../src/testing/fake-ae/es3-runtime.js";
import {
  FakeApplication,
  createDefaultComp,
  createFakeGlobals,
} from "../../src/testing/fake-ae/object-model.js";

const dirs: string[] = [];
const timers: NodeJS.Timeout[] = [];

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function channelDir(): string {
  return tmpDir("a8n-receiver-channel-");
}

function sessionRoot(): string {
  return tmpDir("a8n-receiver-session-");
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      if (check()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(5);
  }
  const detail =
    lastError === null
      ? ""
      : ` (last probe error: ${lastError instanceof Error ? lastError.message : JSON.stringify(lastError)})`;
  throw new Error(`timed out waiting for ${what}${detail}`);
}

function writeJson(path: string, value: unknown): void {
  const part = `${path}.part`;
  writeFileSync(part, JSON.stringify(value), { mode: 0o600 });
  rmSync(path, { force: true });
  renameSync(part, path);
}

/* ------------------------------------------- fake AE peer (real host code) */

type FakeReceiver = {
  readonly instance: string;
  /** The host pid the plug-in reports in its heartbeat (#748/#750). */
  readonly pid: number;
  readonly app: FakeApplication;
  /** One heartbeat, exactly as receiver_state.cpp emits it. */
  beat(
    aeVersion?: string,
    plugin?: {
      pluginVersion?: string | undefined;
      arch?: string | undefined;
      /** null simulates a pre-#729 plug-in that reports no digest. */
      buildSha256?: string | null;
    },
  ): void;
  /** Claim + execute every pending job once (one idle dispatch). */
  pump(execute?: boolean): number;
};

/**
 * The arch vocabulary the plug-in build and the artifact manifest
 * speak (#761): Node's `x64` is `x86_64` there, `arm64` is unchanged.
 * The fake receiver reports this, never raw `process.arch`.
 */
function buildArch(): string {
  return process.arch === "x64" ? "x86_64" : process.arch;
}

/** The artifact identity the fake plug-in reports and tests pin. */
const TEST_PLUGIN_VERSION = "0.8.0";
const TEST_BUILD_SHA = "ab".repeat(32);

function testArtifactManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    name: "A8NReceiver",
    os: "darwin",
    arch: buildArch(),
    pluginVersion: TEST_PLUGIN_VERSION,
    buildId: "deadbeef",
    protocol: 1,
    executableSha256: TEST_BUILD_SHA,
    builtAt: Date.now(),
    ...overrides,
  };
}

/**
 * The Node stand-in for the A8NReceiver plug-in. It reads channel.json
 * for the credentials the plug-in would have read at activation, writes
 * the heartbeat, and on each pump claims jobs in the plug-in's order —
 * state record first, job file second — then runs the claimed script
 * through the ES3 runtime, as `AEGP_ExecuteScript` would.
 */
function startFakeReceiver(
  root: string,
  instance = "rfake0001",
  pid = 424242,
  options?: { readonly omitHeartbeatPid?: boolean },
): FakeReceiver {
  const app = new FakeApplication();
  app.version = "26.5.0";
  if (app.project.numItems === 0) {
    app.project.load(createDefaultComp(), null);
  }
  // `$.global` outlives every script run in a real AE process; the
  // session store and dispatcher state live there.
  const engineGlobal: Record<string, unknown> = {};
  let scriptSeq = 0;

  const meta = (): { channel: string; token: string; revoked?: boolean } | null => {
    const path = join(root, "channel.json");
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8")) as {
      channel: string;
      token: string;
      revoked?: boolean;
    };
  };

  const receiver: FakeReceiver = {
    instance,
    pid,
    app,
    beat(aeVersion = "26.5", plugin) {
      const m = meta();
      if (m === null || m.revoked === true) return;
      const identity = {
        pluginVersion: TEST_PLUGIN_VERSION,
        arch: buildArch(),
        buildSha256: TEST_BUILD_SHA,
        ...plugin,
      };
      writeJson(join(root, "state.json"), {
        v: 1,
        kind: "in-ae-receiver",
        protocol: 1,
        instance: receiver.instance,
        channel: m.channel,
        pluginId: 7,
        aeVersion,
        pluginVersion: identity.pluginVersion,
        arch: identity.arch,
        ...(identity.buildSha256 === null || identity.buildSha256 === undefined
          ? {}
          : { buildSha256: identity.buildSha256 }),
        activatedAt: Date.now(),
        lastTick: Date.now(),
        pollMs: 100,
        ...(options?.omitHeartbeatPid === true ? {} : { pid: receiver.pid }),
      });
    },
    pump(execute = true) {
      const m = meta();
      if (m === null || m.revoked === true) return 0;
      const inbox = join(root, "inbox");
      const outbox = join(root, "outbox");
      if (!existsSync(inbox)) return 0;
      const jobs = readdirSync(inbox).filter((n) => n.endsWith(".job.json")).sort();
      let handled = 0;
      for (const name of jobs) {
        const id = name.slice(0, -".job.json".length);
        const jobPath = join(inbox, name);
        const job = JSON.parse(readFileSync(jobPath, "utf-8")) as {
          id: string;
          channel: string;
          token: string;
          instance?: string;
          expiresAt: number;
          script: string;
          resultPath: string;
        };
        const refuse = (state: string, reason?: string) => {
          writeJson(join(outbox, `${id}.state.json`), {
            v: 1, id, channel: m.channel, state, at: Date.now(),
            ...(reason === undefined ? {} : { reason }),
          });
          rmSync(jobPath, { force: true });
          handled++;
        };
        // The plug-in's own gates: credentials, generation, then expiry.
        if (job.channel !== m.channel || job.token !== m.token || job.id !== id) {
          refuse("refused", "channel-mismatch");
          continue;
        }
        if (job.instance !== undefined && job.instance !== receiver.instance) {
          refuse("refused", "instance-mismatch");
          continue;
        }
        if (job.expiresAt <= Date.now()) {
          refuse("expired");
          continue;
        }
        writeJson(join(outbox, `${id}.state.json`), {
          v: 1, id, channel: m.channel, state: "claimed", at: Date.now(),
        });
        rmSync(jobPath, { force: true });
        if (!execute) {
          // Claimed but never finished — the wedged-script stand-in
          // for #730 quarantine tests.
          handled++;
          continue;
        }

        // AEGP_ExecuteScript: run the claimed script text in the AE
        // engine's script context. The entry script embeds the request
        // and result paths; the real host/a8n.js answers the request.
        scriptSeq += 1;
        const entryPath = join(tmpDir("a8n-rx-entry-"), `job-${scriptSeq}.jsx`);
        writeFileSync(entryPath, job.script, "utf-8");
        runHostScript(entryPath, createFakeGlobals(app), { engineGlobal });
        writeJson(join(outbox, `${id}.state.json`), {
          v: 1, id, channel: m.channel, state: "done", at: Date.now(),
        });
        handled++;
      }
      return handled;
    },
  };
  return receiver;
}

/** Runs the fake receiver on an interval; returns the timer to stop it. */
function runFakeReceiver(receiver: FakeReceiver, intervalMs = 5): NodeJS.Timeout {
  const timer = setInterval(() => {
    receiver.beat();
    receiver.pump();
  }, intervalMs);
  timer.unref?.();
  timers.push(timer);
  return timer;
}

/* ------------------------------------------------------------- helpers */

/** The session layout the driver writes: staging/inbox/outbox under root. */
function createEntryLayout(root: string, id: string): {
  entryPath: string;
  requestPath: string;
  resultPath: string;
} {
  const staging = join(root, "staging");
  const inbox = join(root, "inbox");
  const outbox = join(root, "outbox");
  mkdirSync(staging, { recursive: true });
  mkdirSync(inbox, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  return {
    entryPath: join(staging, `${id}.entry.jsx`),
    requestPath: join(inbox, `${id}.request.json`),
    resultPath: join(outbox, `${id}.result.json`),
  };
}

function writeRequestFile(paths: { requestPath: string }, id: string): void {
  writeJson(paths.requestPath, {
    v: 1,
    id,
    method: "app.info",
    params: {},
    timeoutMs: 30_000,
  });
}

const HOST_SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "host",
  "a8n.js",
);

/** A real bootstrap entry script — the same bytes the driver stages. */
function realEntryLayout(root: string, id: string): {
  entryPath: string;
  requestPath: string;
  resultPath: string;
} {
  const paths = createEntryLayout(root, id);
  writeRequestFile(paths, id);
  const staged = stageHostScript(join(root, "staging"), HOST_SCRIPT);
  writeBootstrapScript({
    entryPath: paths.entryPath,
    hostScriptPath: staged,
    requestPath: paths.requestPath,
    resultPath: paths.resultPath,
    id,
  });
  return paths;
}

/**
 * A transport whose channel is prepared and whose fake receiver only
 * heartbeats — jobs stay pending so their published bytes can be read.
 */
async function heartbeatOnlyTransport(dir: string, instance?: string) {
  const receiver = startFakeReceiver(dir, instance);
  const timer = setInterval(() => receiver.beat(), 5);
  timer.unref?.();
  timers.push(timer);
  const transport = new InAeReceiverTransport({ channelDir: dir, platform: "darwin" });
  await transport.launch();
  return { transport, receiver, stopBeats: () => clearInterval(timer) };
}

afterEach(() => {
  for (const timer of timers.splice(0)) clearInterval(timer);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------- tests */

describe("InAeReceiverTransport", () => {
  it("is available on darwin and win32 and refuses other platforms", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    prepareReceiverChannel(dir);
    const mac = new InAeReceiverTransport({ channelDir: dir, platform: "darwin" });
    await expect(mac.available()).resolves.toBe(true);
    const win = new InAeReceiverTransport({ channelDir: dir, platform: "win32", arch: "x64" });
    await expect(win.available()).resolves.toBe(true);
    const linux = new InAeReceiverTransport({ channelDir: dir, platform: "linux" });
    await expect(linux.available()).resolves.toBe(false);
    await expect(linux.launch()).rejects.toThrow(HostUnavailableError);
    await expect(linux.launch()).rejects.toThrow(/macOS and Windows only/);
  });

  it("refuses launch when no receiver heartbeat arrives", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    // Injected clock: the 15s heartbeat wait burns instantly.
    let now = 1_000;
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
    });
    await expect(transport.launch()).rejects.toThrow(HostUnavailableError);
    await expect(transport.launch()).rejects.toThrow(/A8NReceiver heartbeat/);
  });

  it("binds the heartbeat instance and honours the instance pin", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    await heartbeatOnlyTransport(dir, "rinstance-a");

    const wrong = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      expectedInstance: "rinstance-b",
    });
    await expect(wrong.launch()).rejects.toThrow(/not the pinned/);

    const right = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      expectedInstance: "rinstance-a",
    });
    await expect(right.launch()).resolves.toBeUndefined();
    expect(right.boundInstance()).toBe("rinstance-a");
  });

  it("refuses the aeVersion pin on a version mismatch", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const timer = setInterval(() => receiver.beat("26.5"), 5);
    timer.unref?.();
    timers.push(timer);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      expectedAeVersion: "27.0",
    });
    await expect(transport.launch()).rejects.toThrow(/refusing to operate a different install/);
  });

  it("attests the artifact manifest and reports the plug-in identity", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest());
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).resolves.toBeUndefined();
    expect(transport.attestation().receiverPlugin).toEqual({
      pluginVersion: TEST_PLUGIN_VERSION,
      buildSha256: TEST_BUILD_SHA,
    });
  });

  it("refuses when the heartbeat build digest differs from the manifest", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest());
    const receiver = startFakeReceiver(dir);
    // A same-version plug-in built from different bytes must not pass.
    const timer = setInterval(
      () => receiver.beat("26.5", { buildSha256: "cd".repeat(32) }),
      5,
    );
    timer.unref?.();
    timers.push(timer);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).rejects.toThrow(/does not attest/);
  });

  it("refuses a pre-#729 plug-in that reports no build identity", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest());
    const receiver = startFakeReceiver(dir);
    const timer = setInterval(
      () =>
        receiver.beat("26.5", {
          pluginVersion: undefined,
          arch: undefined,
          buildSha256: null,
        }),
      5,
    );
    timer.unref?.();
    timers.push(timer);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).rejects.toThrow(/does not attest/);
  });

  it("refuses an artifact manifest for a different arch", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    const other = process.arch === "arm64" ? "x86_64" : "arm64";
    writeJson(manifestPath, testArtifactManifest({ arch: other }));
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).rejects.toThrow(/targets .*\//);
  });

  it("refuses a malformed artifact manifest", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, { v: 1, name: "A8NReceiver" });
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).rejects.toThrow(/invalid receiver artifact manifest/);
  });

  it("publishes a job the plug-in contract can verify", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { transport } = await heartbeatOnlyTransport(dir);
    const session = sessionRoot();
    const paths = createEntryLayout(session, "job-verify-1");
    writeRequestFile(paths, "job-verify-1");
    writeFileSync(paths.entryPath, "entry-script-body", "utf-8");

    await transport.invoke(paths.entryPath, { deadline: performance.now() + 10_000 });

    const jobPath = join(dir, "inbox", "job-verify-1.job.json");
    const job = JSON.parse(readFileSync(jobPath, "utf-8")) as Record<string, unknown>;
    const meta = readReceiverChannelMeta(dir);
    expect(job.v).toBe(1);
    expect(job.channel).toBe(meta?.channel);
    expect(job.token).toBe(meta?.token);
    expect(job.id).toBe("job-verify-1");
    expect(job.method).toBe("app.info");
    expect(job.script).toBe("entry-script-body");
    expect(job.scriptSha256).toBe(
      createHash("sha256").update("entry-script-body", "utf-8").digest("hex"),
    );
    expect(job.resultPath).toBe(paths.resultPath);
    // The job is bound to the answering generation (#740): a plug-in
    // in any other After Effects refuses it.
    expect(job.instance).toBe("rfake0001");
    expect(typeof job.expiresAt).toBe("number");
    expect(job.expiresAt as number).toBeGreaterThan(Date.now());
    if (process.platform !== "win32") {
      expect(statSync(jobPath).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses a second invoke while one is in flight", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { transport } = await heartbeatOnlyTransport(dir);
    const session = sessionRoot();
    const p1 = createEntryLayout(session, "inflight-1");
    const p2 = createEntryLayout(session, "inflight-2");
    writeRequestFile(p1, "inflight-1");
    writeRequestFile(p2, "inflight-2");
    writeFileSync(p1.entryPath, "x", "utf-8");
    writeFileSync(p2.entryPath, "x", "utf-8");

    await transport.invoke(p1.entryPath, { deadline: performance.now() + 30_000 });
    await expect(
      transport.invoke(p2.entryPath, { deadline: performance.now() + 30_000 }),
    ).rejects.toThrow(ScriptNotSentError);
    await expect(
      transport.invoke(p2.entryPath, { deadline: performance.now() + 30_000 }),
    ).rejects.toThrow(/already has request inflight-1 in flight/);

    // Once the plug-in reaches a channel-bound terminal verdict the
    // in-flight guard clears (its pump polls every 100 ms) and the
    // next request publishes.
    writeJson(join(dir, "outbox", "inflight-1.state.json"), {
      v: 1, id: "inflight-1",
      channel: readReceiverChannelMeta(dir)?.channel,
      state: "done", at: Date.now(),
    });
    await sleep(300);
    await transport.invoke(p2.entryPath, { deadline: performance.now() + 30_000 });
    expect(existsSync(join(dir, "inbox", "inflight-2.job.json"))).toBe(true);
  });

  it("refuses delivery after the channel was re-prepared (stale generation)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { transport } = await heartbeatOnlyTransport(dir);
    const session = sessionRoot();
    const p = createEntryLayout(session, "stale-1");
    writeRequestFile(p, "stale-1");
    writeFileSync(p.entryPath, "x", "utf-8");

    // A second session re-prepares the same root: new channel id + token.
    prepareReceiverChannel(dir);
    await expect(
      transport.invoke(p.entryPath, { deadline: performance.now() + 10_000 }),
    ).rejects.toThrow(ScriptNotSentError);
    await expect(
      transport.invoke(p.entryPath, { deadline: performance.now() + 10_000 }),
    ).rejects.toThrow(/revoked or re-prepared/);
  });

  it("refuses delivery when the heartbeat names a different instance", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const first = await heartbeatOnlyTransport(dir, "rinstance-a");
    const session = sessionRoot();
    const p = createEntryLayout(session, "instance-1");
    writeRequestFile(p, "instance-1");
    writeFileSync(p.entryPath, "x", "utf-8");

    // The plug-in reloads: same channel, new instance id. The old
    // receiver stops heartbeating so the two never race state.json.
    first.stopBeats();
    const fake2 = startFakeReceiver(dir, "rinstance-b");
    runFakeReceiver(fake2);
    await waitFor(
      () => readReceiverHeartbeat(dir)?.instance === "rinstance-b",
      "new instance heartbeat",
    );
    await expect(
      first.transport.invoke(p.entryPath, { deadline: performance.now() + 10_000 }),
    ).rejects.toThrow(/now instance rinstance-b/);
  });

  it("refuses a stale job file left by an earlier crashed session", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { transport } = await heartbeatOnlyTransport(dir);
    const session = sessionRoot();
    const p = createEntryLayout(session, "stale-file-1");
    writeRequestFile(p, "stale-file-1");
    writeFileSync(p.entryPath, "x", "utf-8");
    // A previous attempt died after publishing but before the verdict.
    writeJson(join(dir, "inbox", "stale-file-1.job.json"), { v: 1, orphan: true });

    await expect(
      transport.invoke(p.entryPath, { deadline: performance.now() + 10_000 }),
    ).rejects.toThrow(ScriptNotSentError);
    await expect(
      transport.invoke(p.entryPath, { deadline: performance.now() + 10_000 }),
    ).rejects.toThrow(/already exists/);
  });

  it("disconnect revokes the channel and a revoked channel refuses jobs", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({ channelDir: dir, platform: "darwin" });
    await transport.launch();
    await transport.disconnect();
    const meta = readReceiverChannelMeta(dir);
    expect(meta?.revoked).toBe(true);
    // The plug-in honours the revocation: no more heartbeats, no claims.
    expect(readReceiverHeartbeat(dir)).not.toBeNull(); // last beat left in place
    const before = readReceiverHeartbeat(dir)?.lastTick;
    await sleep(30);
    expect(readReceiverHeartbeat(dir)?.lastTick).toBe(before);
  });

  it("reports hostState unknown when the heartbeat is stale", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const timer = runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({ channelDir: dir, platform: "darwin", heartbeatStaleMs: 200 });
    await transport.launch();
    expect(transport.hostState()).toBe("alive");
    // The plug-in stops ticking (unloaded, hung, or AE quit): the last
    // heartbeat stays on disk but ages out — "unknown", never "gone".
    clearInterval(timer);
    await sleep(300);
    expect(transport.hostState()).toBe("unknown");
    await expect(transport.awaitScriptable(50)).resolves.toBe(false);
  });

  it("throws ScriptNotSentError when the request file does not match the entry", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { transport } = await heartbeatOnlyTransport(dir);
    const session = sessionRoot();
    const p = createEntryLayout(session, "mismatch-1");
    writeJson(p.requestPath, {
      v: 1, id: "different-id", method: "app.info", params: {}, timeoutMs: 30_000,
    });
    writeFileSync(p.entryPath, "x", "utf-8");
    await expect(
      transport.invoke(p.entryPath, { deadline: performance.now() + 10_000 }),
    ).rejects.toThrow(ScriptNotSentError);
  });
});

describe("driver session over the in-AE receiver", () => {
  it("runs the readiness probe and calls through the real host script, then revokes on close", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);

    const ae = await AfterEffects.launch({
      sessionRoot: session,
      transport: new InAeReceiverTransport({ channelDir: dir, platform: "darwin" }),
    });
    await expect(ae.version()).resolves.toBe("26.5.0");
    const stopped = await ae.close();
    // Attached ownership: the receiver never quits the user's AE.
    expect(stopped.quit).toBe(false);
    expect(receiver.app.quitCount).toBe(0);
    expect(readReceiverChannelMeta(dir)?.revoked).toBe(true);
  });

  it("survives a host-side error and answers the next request", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);

    const trace = new TraceRecorder({ file: join(session, "trace.jsonl") });
    const transport = new InAeReceiverTransport({ channelDir: dir, platform: "darwin" });
    const driver = new AeDriver({ transport, sessionRoot: session, trace });
    const started = driver.start();
    await waitFor(
      () => readdirSync(join(session, "inbox")).some((n) => n.endsWith(".request.json")),
      "probe request",
    );
    const info = await started;
    expect(info.version).toBe("26.5.0");

    // An unknown method is a host-side failure envelope, not a transport
    // failure: the session must stay usable for the next request.
    await expect(
      driver.call("no.such.method", {}, { timeoutMs: 5_000 }),
    ).rejects.toThrow();
    await expect(
      driver.call<{ version: string }>("app.info", {}, { timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ version: "26.5.0" });

    const stopped = await driver.stop();
    expect(stopped.quit).toBe(false);
    expect(receiver.app.quitCount).toBe(0);
  });
});

describe("quarantine and requalification (#730)", () => {
  const fastGrace = { expiryGraceMs: 0, inFlightDropGraceMs: 40 };

  async function wedgedSetup(dir: string) {
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      ...fastGrace,
    });
    await transport.launch();
    return { transport, receiver, stopBeats: () => clearInterval(beatTimer) };
  }

  async function publishJob(
    transport: InAeReceiverTransport,
    session: string,
    id: string,
  ) {
    const p = createEntryLayout(session, id);
    writeRequestFile(p, id);
    writeFileSync(p.entryPath, "entry-script-body", "utf-8");
    await transport.invoke(p.entryPath, { deadline: performance.now() + 500 });
    return p;
  }

  it("returns true from requalify when nothing is quarantined", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { transport } = await wedgedSetup(dir);
    await expect(transport.requalify(100)).resolves.toBe(true);
    expect(transport.quarantine()).toBeNull();
  });

  it("quarantines an unrecovered job and refuses the next invoke", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const { transport, receiver } = await wedgedSetup(dir);
    await publishJob(transport, session, "wedge-1");
    // Claimed on the plug-in side but never executed: no verdict, no result.
    expect(receiver.pump(false)).toBe(1);

    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    expect(transport.quarantine()?.id).toBe("wedge-1");

    const p2 = createEntryLayout(session, "wedge-2");
    writeRequestFile(p2, "wedge-2");
    writeFileSync(p2.entryPath, "x", "utf-8");
    await expect(
      transport.invoke(p2.entryPath, { deadline: performance.now() + 5_000 }),
    ).rejects.toThrow(/quarantined/);

    // Same instance keeps beating — no recovery proof, so requalify
    // times out and the quarantine stands.
    await expect(transport.requalify(300)).resolves.toBe(false);
    expect(transport.quarantine()).not.toBeNull();
    await expect(
      transport.invoke(p2.entryPath, { deadline: performance.now() + 5_000 }),
    ).rejects.toThrow(/quarantined/);
  });

  it("clears quarantine only on a channel-bound terminal record", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const { transport, receiver } = await wedgedSetup(dir);
    const p = await publishJob(transport, session, "wedge-late");
    expect(receiver.pump(false)).toBe(1);
    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);

    // A bare result file is NOT recovery proof (#740): the plug-in
    // writes the terminal record after the script AND envelope are
    // done, and only that record binds the verdict to this channel.
    writeJson(p.resultPath, { v: 1, id: "wedge-late", ok: true });
    await sleep(300);
    expect(transport.quarantine()).not.toBeNull();

    // A terminal record WITHOUT the channel binding is not proof either.
    writeJson(join(dir, "outbox", "wedge-late.state.json"), {
      v: 1, id: "wedge-late", state: "done", at: Date.now(),
    });
    await sleep(300);
    expect(transport.quarantine()).not.toBeNull();

    // An unknown state string is not a terminal verdict.
    writeJson(join(dir, "outbox", "wedge-late.state.json"), {
      v: 1, id: "wedge-late",
      channel: readReceiverChannelMeta(dir)?.channel,
      state: "finished-ish", at: Date.now(),
    });
    await sleep(300);
    expect(transport.quarantine()).not.toBeNull();

    // The channel-bound terminal record is the recovery proof.
    writeJson(join(dir, "outbox", "wedge-late.state.json"), {
      v: 1, id: "wedge-late",
      channel: readReceiverChannelMeta(dir)?.channel,
      state: "done", at: Date.now(),
    });
    await waitFor(() => transport.quarantine() === null, "late recovery", 5_000);

    const p2 = await publishJob(transport, session, "after-late");
    expect(p2.resultPath).toContain("after-late");
  });

  it("requalifies across a plug-in generation change and runs the next job", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const { transport, receiver, stopBeats } = await wedgedSetup(dir);
    await publishJob(transport, session, "wedge-gen");
    expect(receiver.pump(false)).toBe(1);
    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    expect(transport.quarantine()?.id).toBe("wedge-gen");

    // The wedged generation is gone (AE/plug-in restarted): a new
    // instance answers on the same channel root.
    stopBeats();
    const receiver2 = startFakeReceiver(dir, "rinstance-b");
    runFakeReceiver(receiver2);

    await expect(transport.requalify(5_000)).resolves.toBe(true);
    expect(transport.quarantine()).toBeNull();
    expect(transport.boundInstance()).toBe("rinstance-b");
    // The channel rotated: nothing stamped with the old token is claimed.
    const meta = readReceiverChannelMeta(dir);
    expect(meta?.revoked).toBeUndefined();

    // Next job on the new generation succeeds end-to-end: a real
    // bootstrap entry runs host/a8n.js and writes a real result.
    const p2 = realEntryLayout(session, "after-gen");
    await transport.invoke(p2.entryPath, { deadline: performance.now() + 5_000 });
    await waitFor(() => existsSync(p2.resultPath), "next-job result", 5_000);
    const result = JSON.parse(readFileSync(p2.resultPath, "utf-8")) as {
      ok?: boolean;
      result?: { version?: string };
    };
    expect(result.ok).toBe(true);
    expect(result.result?.version).toBe("26.5.0");
  });
});

describe("unresolved-job ledger and closure verdict (#740)", () => {
  const fastGrace = { expiryGraceMs: 0, inFlightDropGraceMs: 40 };

  it("keeps an unproven job in the ledger across caller exit and refuses re-entry until the owner process is gone", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const OWNER_PID = 424242;
    const OWNER_START = 1_700_000_000_000;
    // The fake census the reconciler consults: the owning AE process
    // is "alive" until the test removes it — heartbeat presence alone
    // never proves process death (#750).
    let census: HostProcess[] = [
      { pid: OWNER_PID, startedAt: OWNER_START, executable: "/fake/AE" },
    ];
    const processes = () => census;
    const receiver = startFakeReceiver(dir, "rfake0001", OWNER_PID);
    const beatTimer = runFakeReceiver(receiver);
    const t1 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      processes,
      ...fastGrace,
    });
    await t1.launch();
    const p = createEntryLayout(session, "ledger-wedge");
    writeRequestFile(p, "ledger-wedge");
    writeFileSync(p.entryPath, "x", "utf-8");
    await t1.invoke(p.entryPath, { deadline: performance.now() + 500 });
    // Claimed on the plug-in side, never executed: host-side completion
    // is unproven when the caller goes away.
    expect(receiver.pump(false)).toBe(1);
    await t1.disconnect();

    // The ledger entry survives the transport: closure evidence says
    // the work is unresolved, not clean.
    expect(t1.closureVerdict()).toMatchObject({ kind: "unresolved" });
    // The old receiver's heartbeat stops (its plug-in is inert), but
    // its AE process is still alive in the census.
    clearInterval(beatTimer);

    // The owner process still lives → re-entry is refused even though
    // the next launch would bind a different receiver instance.
    const receiver2 = startFakeReceiver(dir, "rinstance-b", 555555);
    runFakeReceiver(receiver2);
    const t2 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      processes,
    });
    await expect(t2.launch()).rejects.toThrow(/unresolved job/);

    // Only proven owner-process loss releases the entry.
    census = [];
    const t3 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      processes,
    });
    await expect(t3.launch()).resolves.toBeUndefined();
    expect(t3.boundInstance()).toBe("rinstance-b");
    expect(t3.closureVerdict()).toEqual({ kind: "clean" });
    await t3.disconnect();
  });

  it("resolves an entry whose owner pid was recycled (start time differs)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const OWNER_PID = 424242;
    const OWNER_START = 1_700_000_000_000;
    let census: HostProcess[] = [
      { pid: OWNER_PID, startedAt: OWNER_START, executable: "/fake/AE" },
    ];
    const processes = () => census;
    const receiver = startFakeReceiver(dir, "rfake0001", OWNER_PID);
    const beatTimer = runFakeReceiver(receiver);
    const t1 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      processes,
      ...fastGrace,
    });
    await t1.launch();
    const p = createEntryLayout(session, "ledger-recycle");
    writeRequestFile(p, "ledger-recycle");
    writeFileSync(p.entryPath, "x", "utf-8");
    await t1.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump(false)).toBe(1);
    await t1.disconnect();
    expect(t1.closureVerdict()).toMatchObject({ kind: "unresolved" });
    clearInterval(beatTimer);

    // Same pid, different start time → the original owner is gone and
    // the pid now belongs to an unrelated process.
    census = [
      { pid: OWNER_PID, startedAt: OWNER_START + 60_000, executable: "/other/proc" },
    ];
    const receiver2 = startFakeReceiver(dir, "rinstance-b", 555555);
    runFakeReceiver(receiver2);
    const t2 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      processes,
    });
    await expect(t2.launch()).resolves.toBeUndefined();
    await t2.disconnect();
  });

  it("never resolves an unbound ledger entry by generation loss (#750)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    // A plug-in too old to report `pid` in its heartbeat: the ledger
    // entry carries no owner binding, so no census evidence can ever
    // prove its generation ended — re-entry stays refused.
    const receiver = startFakeReceiver(dir, "rfake0001", 424242, {
      omitHeartbeatPid: true,
    });
    const beatTimer = runFakeReceiver(receiver);
    const t1 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      ...fastGrace,
    });
    await t1.launch();
    const p = createEntryLayout(session, "ledger-nopid");
    writeRequestFile(p, "ledger-nopid");
    writeFileSync(p.entryPath, "x", "utf-8");
    await t1.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump(false)).toBe(1);
    await t1.disconnect();
    expect(t1.closureVerdict()).toMatchObject({ kind: "unresolved" });

    // Even with every process gone from the census, the unbound entry
    // cannot be proven resolved.
    const receiver2 = startFakeReceiver(dir, "rinstance-b", 555555);
    runFakeReceiver(receiver2);
    const t2 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      processes: () => [],
    });
    await expect(t2.launch()).rejects.toThrow(/unresolved job/);
    clearInterval(beatTimer);
  });

  it("releases the ledger entry on a channel-bound terminal record", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    const beatTimer = runFakeReceiver(receiver);
    const t1 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      ...fastGrace,
    });
    await t1.launch();
    const p = createEntryLayout(session, "ledger-done");
    writeRequestFile(p, "ledger-done");
    writeFileSync(p.entryPath, "x", "utf-8");
    await t1.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump()).toBe(1);
    await waitFor(
      () => t1.closureVerdict().kind === "clean",
      "ledger entry cleared",
    );
    await t1.disconnect();

    // Nothing unresolved: the next launch binds immediately.
    const t2 = new InAeReceiverTransport({ channelDir: dir, platform: "darwin" });
    await expect(t2.launch()).resolves.toBeUndefined();
    await t2.disconnect();
    clearInterval(beatTimer);
  });

  it("does not settle the ledger on a result envelope alone (#766)", async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    const beatTimer = runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      ...fastGrace,
    });
    await transport.launch();
    const p = createEntryLayout(session, "ledger-envelope");
    writeRequestFile(p, "ledger-envelope");
    writeFileSync(p.entryPath, "x", "utf-8");
    await transport.invoke(p.entryPath, { deadline: performance.now() + 500 });
    // Claimed on the plug-in side but never executed: no result, no
    // terminal record.
    expect(receiver.pump(false)).toBe(1);

    // The validated result envelope lands WITHOUT the terminal
    // record — the session died between the two writes. The in-flight
    // slot frees, but the ledger entry must NOT settle: host-side
    // completion is still unproven.
    writeJson(p.resultPath, { v: 1, id: "ledger-envelope", ok: true });
    await waitFor(
      () => transport.closureVerdict().kind === "unresolved",
      "envelope-only job stays unresolved",
    );
    // And it is genuinely unresolved evidence, not a stale read.
    expect(transport.closureVerdict()).toMatchObject({ kind: "unresolved" });

    // Only the channel-bound terminal record settles the entry.
    const channel = (
      JSON.parse(readFileSync(join(dir, "channel.json"), "utf-8")) as {
        channel: string;
      }
    ).channel;
    writeJson(join(dir, "outbox", "ledger-envelope.state.json"), {
      v: 1,
      id: "ledger-envelope",
      channel,
      state: "done",
      at: Date.now(),
    });
    await waitFor(
      () => transport.closureVerdict().kind === "clean",
      "terminal record settles the ledger",
    );
    await transport.disconnect();
    clearInterval(beatTimer);
  });

  it("reports in-flight and quarantined verdicts", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      ...fastGrace,
    });
    await transport.launch();
    expect(transport.closureVerdict()).toEqual({ kind: "clean" });

    const p = createEntryLayout(session, "cv-1");
    writeRequestFile(p, "cv-1");
    writeFileSync(p.entryPath, "x", "utf-8");
    await transport.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(transport.closureVerdict()).toEqual({ kind: "in-flight", id: "cv-1" });

    // Claimed but never finished → quarantine is itself closure evidence.
    expect(receiver.pump(false)).toBe(1);
    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    expect(transport.closureVerdict()).toMatchObject({
      kind: "quarantined",
      id: "cv-1",
    });
    await transport.disconnect();
  });
});

/* ------------------------------------------- win32 attached route (#761) */

describe("InAeReceiverTransport win32 attached route (#761)", () => {
  const fastGrace = { expiryGraceMs: 0, inFlightDropGraceMs: 40 };

  /** A fake AE install: `<dir>/Support Files/AfterFX.exe` must exist. */
  function fakeWindowsInstall(): { installDir: string; executable: string } {
    // Canonicalize DOS 8.3 segments (`RUNNER~1` under the CI runner's
    // TEMP): an install spelling with one makes every install-scope
    // comparison undecidable by design (#332).
    const installDir = canonicalWindowsPath(tmpDir("a8n-win-ae-"));
    const support = join(installDir, "Support Files");
    mkdirSync(support, { recursive: true });
    const executable = join(support, "AfterFX.exe");
    writeFileSync(executable, "");
    return { installDir, executable };
  }

  function win32Census(executable: string, pid: number, identity?: string): HostProcess[] {
    return [
      {
        pid,
        startedAt: 1_700_000_000_000,
        executable,
        ...(identity === undefined ? {} : { identity }),
      },
    ];
  }

  // Canonical kernel identity is unix epoch µs as a decimal string
  // (#761): 2026-01-01T00:00:00Z = 1767225600 s → 1767225600000000 µs.
  const WIN32_IDENTITY = "1767225600000000";
  const WIN32_IDENTITY_ALT = "1767225609000000";

  /** The mandatory product manifest + a beating plug-in for win32 tests. */
  function win32Artifact(dir: string): string {
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest({ os: "windows", arch: "x86_64" }));
    return manifestPath;
  }

  /** Beats with build-vocabulary arch ("x86_64") like the real plug-in. */
  function runWin32Receiver(receiver: FakeReceiver): NodeJS.Timeout {
    const timer = setInterval(() => {
      receiver.beat("26.5", { arch: "x86_64" });
      receiver.pump();
    }, 5);
    timer.unref?.();
    timers.push(timer);
    return timer;
  }

  it("launches and attests a windows artifact manifest", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { installDir, executable } = fakeWindowsInstall();
    const manifestPath = win32Artifact(dir);
    const receiver = startFakeReceiver(dir, "rfake-win", 5150);
    runWin32Receiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes: () => win32Census(executable, 5150, WIN32_IDENTITY),
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).resolves.toBeUndefined();
    expect(transport.boundInstance()).toBe("rfake-win");
    expect(transport.attestation().platform).toEqual({ os: "win32", arch: "x64" });
    expect(transport.attestation().receiverPlugin).toEqual({
      pluginVersion: TEST_PLUGIN_VERSION,
      buildSha256: TEST_BUILD_SHA,
    });
    await transport.disconnect();
  });

  it("refuses a darwin artifact manifest on win32", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { installDir, executable } = fakeWindowsInstall();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest());
    const receiver = startFakeReceiver(dir);
    runFakeReceiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes: () => win32Census(executable, 5150, WIN32_IDENTITY),
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).rejects.toThrow(/targets darwin\//);
  });

  it("refuses win32 launch without the product manifest", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { installDir, executable } = fakeWindowsInstall();
    const receiver = startFakeReceiver(dir);
    runWin32Receiver(receiver);
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes: () => win32Census(executable, 5150, WIN32_IDENTITY),
    });
    await expect(transport.launch()).rejects.toThrow(/pluginArtifact/);
    expect(await transport.available()).toBe(true);
  });

  it("reports unavailable on an unqualified win32 arch", { timeout: 30_000 }, async () => {
    const transport = new InAeReceiverTransport({
      channelDir: channelDir(),
      platform: "win32",
      arch: "arm64",
    });
    expect(await transport.available()).toBe(false);
    await expect(transport.launch()).rejects.toThrow(/no qualified build/);
  });

  it("scopes the census to the pinned install and refuses ambiguity", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { installDir, executable } = fakeWindowsInstall();
    const manifestPath = win32Artifact(dir);
    const receiver = startFakeReceiver(dir);
    runWin32Receiver(receiver);

    // A second AfterFX.exe under a DIFFERENT install is not a candidate.
    const foreign =
      "D:\\Other\\Adobe After Effects 2025\\Support Files\\AfterFX.exe";
    const scoped = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes: () => [
        ...win32Census(executable, 5150, WIN32_IDENTITY),
        { pid: 6262, startedAt: 1_700_000_000_000, executable: foreign },
      ],
      pluginArtifact: manifestPath,
    });
    await expect(scoped.launch()).resolves.toBeUndefined();
    await scoped.disconnect();

    // Two PROVEN same-install instances cannot be told apart — refuse.
    const dir2 = channelDir();
    const manifestPath2 = win32Artifact(dir2);
    const receiver2 = startFakeReceiver(dir2);
    runWin32Receiver(receiver2);
    const ambiguous = new InAeReceiverTransport({
      channelDir: dir2,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes: () => [
        ...win32Census(executable, 5150, WIN32_IDENTITY),
        { pid: 6262, startedAt: 1_700_000_000_000, executable, identity: WIN32_IDENTITY_ALT },
      ],
      pluginArtifact: manifestPath2,
    });
    await expect(ambiguous.launch()).rejects.toThrow(/exactly one After Effects/);
  });

  it("refuses to bind when an install-scoped candidate is undecidable", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { installDir, executable } = fakeWindowsInstall();
    const manifestPath = win32Artifact(dir);
    const receiver = startFakeReceiver(dir);
    runWin32Receiver(receiver);

    // Windows will not reveal the image path (elevated process): the
    // census entry cannot be proven same-install OR foreign, so the
    // channel must refuse rather than attach to a guess (#761 audit).
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes: () => [
        ...win32Census(executable, 5150, WIN32_IDENTITY),
        { pid: 6262, startedAt: 1_700_000_000_000, executable: "" },
      ],
      pluginArtifact: manifestPath,
    });
    await expect(transport.launch()).rejects.toThrow(/undecidable image path/);
  });

  it("runs the owned route on win32 through the job-object launcher (#730)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const { installDir, executable } = fakeWindowsInstall();
    const manifestPath = win32Artifact(dir);
    const OWNED_PID = 5150;
    const receiver = startFakeReceiver(dir, "rowne da01", OWNED_PID);
    runWin32Receiver(receiver);

    const spawned: { channelDir?: string; installDir?: string }[] = [];
    const terminated: { pid: number; identity?: string }[] = [];
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      ownedInstance: true,
      pluginArtifact: manifestPath,
      processes: () => win32Census(executable, OWNED_PID, WIN32_IDENTITY),
      spawnInstance: (options) => {
        spawned.push({
          channelDir: options.channelDir,
          ...(options.installDir === undefined
            ? {}
            : { installDir: options.installDir }),
        });
        return Promise.resolve({
          pid: OWNED_PID,
          startedAt: 1_700_000_000_000,
          executable,
          identity: WIN32_IDENTITY,
          bundle: executable,
        });
      },
      terminateInstance: (pid, options) => {
        terminated.push({
          pid,
          ...(options?.expected?.identity === undefined
            ? {}
            : { identity: options.expected.identity }),
        });
        return Promise.resolve({ pid, outcome: "killed" as const });
      },
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
    });
    await transport.launch();
    expect(spawned).toEqual([{ channelDir: dir, installDir }]);
    expect(transport.ownership().kind).toBe("owned");
    expect(transport.ownedProcess()?.pid).toBe(OWNED_PID);
    expect(transport.ownedProcess()?.identity).toBe(WIN32_IDENTITY);
    // The channel target carries the kernel identity for the plug-in's
    // exact-match check (#761/#730).
    const meta = JSON.parse(
      readFileSync(join(dir, "channel.json"), "utf-8"),
    ) as { target?: { identity?: string } };
    expect(meta.target?.identity).toBe(WIN32_IDENTITY);
    await transport.close();
    expect(terminated).toEqual([{ pid: OWNED_PID, identity: WIN32_IDENTITY }]);
  });

  it("binds ledger owner identity and resolves only on exact identity loss", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const { installDir, executable } = fakeWindowsInstall();
    const manifestPath = win32Artifact(dir);
    const OWNER_PID = 424242;
    let census: HostProcess[] = win32Census(executable, OWNER_PID, WIN32_IDENTITY);
    const processes = () => census;
    const receiver = startFakeReceiver(dir, "rfake0001", OWNER_PID);
    const beatTimer = runWin32Receiver(receiver);
    const t1 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes,
      pluginArtifact: manifestPath,
      ...fastGrace,
    });
    await t1.launch();
    const p = createEntryLayout(session, "win-ledger-wedge");
    writeRequestFile(p, "win-ledger-wedge");
    writeFileSync(p.entryPath, "x", "utf-8");
    await t1.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump(false)).toBe(1);
    await t1.disconnect();
    expect(t1.closureVerdict()).toMatchObject({ kind: "unresolved" });
    // The old receiver's heartbeat stops; its AE process stays in the census.
    clearInterval(beatTimer);

    // Same pid, SAME kernel identity: the owner is still alive even
    // though the heartbeat stopped — re-entry stays refused.
    const receiver2 = startFakeReceiver(dir, "rinstance-b", 555555);
    runWin32Receiver(receiver2);
    const t2 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes,
      pluginArtifact: manifestPath,
    });
    await expect(t2.launch()).rejects.toThrow(/unresolved job/);

    // Same pid, identity missing from the census: unproven, still refused.
    census = win32Census(executable, OWNER_PID);
    const t2b = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes,
      pluginArtifact: manifestPath,
    });
    await expect(t2b.launch()).rejects.toThrow(/unresolved job/);

    // Same pid, different kernel creation time: the pid was recycled —
    // the original owner is provably gone and the entry resolves.
    census = win32Census(executable, OWNER_PID, WIN32_IDENTITY_ALT);
    const t3 = new InAeReceiverTransport({
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      aeInstallDir: installDir,
      processes,
      pluginArtifact: manifestPath,
    });
    await expect(t3.launch()).resolves.toBeUndefined();
    expect(t3.boundInstance()).toBe("rinstance-b");
    expect(t3.closureVerdict()).toEqual({ kind: "clean" });
    await t3.disconnect();
  });
});

/* ------------------------------------------- owned instance (#742) */

describe("InAeReceiverTransport ownedInstance", () => {
  const ownedProcess = {
    pid: 424242,
    startedAt: 1_000,
    executable: "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
    bundle: "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app",
  };

  it("declares its configured ownership mode before launch", { timeout: 30_000 }, () => {
    // Route admission reads this pre-launch: `ownership()` only reports
    // the spawned process after launch, so it cannot pick the route.
    expect(
      new InAeReceiverTransport({ platform: "darwin" }).ownershipMode(),
    ).toBe("attached");
    expect(
      new InAeReceiverTransport({
        ownedInstance: true,
        channelDir: channelDir(),
        platform: "darwin",
      }).ownershipMode(),
    ).toBe("owned");
  });

  it("refuses the default shared channel root", { timeout: 30_000 }, async () => {
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: defaultReceiverChannelDir(),
      platform: "darwin",
    });
    await expect(transport.launch()).rejects.toThrow(HostUnavailableError);
    await expect(transport.launch()).rejects.toThrow(/private channelDir/);
  });

  it("spawns the instance before binding, reports owned, and terminates on close", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const spawned: { channelDir?: string }[] = [];
    const terminated: number[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: (options) => {
        spawned.push({ channelDir: options.channelDir });
        return Promise.resolve(ownedProcess);
      },
      terminateInstance: (pid) => {
        terminated.push(pid);
        return Promise.resolve({ pid, outcome: "terminated" as const });
      },
    });
    await transport.launch();

    // The launcher was pointed at the prepared channel root.
    expect(spawned).toEqual([{ channelDir: dir }]);
    expect(transport.ownership().kind).toBe("owned");
    expect(transport.ownedProcess()?.pid).toBe(424242);
    expect(transport.hostPid()).toBe(424242);
    expect(transport.attestation().pid).toBe(424242);

    await transport.close();
    expect(terminated).toEqual([424242]);
    // After close the transport no longer claims the process.
    expect(transport.ownedProcess()).toBeNull();
  });

  it("terminates the spawned instance when launch fails", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const terminated: number[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      heartbeatWaitMs: 60,
      sleep: async () => {},
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) => {
        terminated.push(pid);
        return Promise.resolve({ pid, outcome: "killed" as const });
      },
    });
    // No receiver heartbeats → launch must fail and reclaim the instance.
    await expect(transport.launch()).rejects.toThrow(/heartbeat/);
    expect(terminated).toEqual([424242]);
    expect(transport.ownership().kind).toBe("attached");
  });

  it("refuses the spawn when the watchdog cannot arm (#730 audit)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    let spawns = 0;
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => {
        spawns++;
        return Promise.resolve(ownedProcess);
      },
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
      startWatchdog: () => ({ pid: undefined, ready: Promise.resolve(false) }),
    });
    // A watchdog that reported no helper pid leaves the instance
    // reclaimable only by this session — an unguarded spawn is refused
    // before spawnInstance is ever called (zero-spawn).
    await expect(transport.launch()).rejects.toThrow(/watchdog/);
    expect(spawns).toBe(0);
    expect(transport.ownedProcess()).toBeNull();
  });

  it("retains owned evidence and refuses re-entry when launch-time reclaim is unproven", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    let outcome: "still-running" | "terminated" = "still-running";
    const terminated: number[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      heartbeatWaitMs: 60,
      sleep: async () => {},
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) => {
        terminated.push(pid);
        return Promise.resolve({ pid, outcome });
      },
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
    });
    // No receiver heartbeats → launch fails; the terminate reports
    // still-running so the owned reference must NOT be dropped.
    await expect(transport.launch()).rejects.toThrow(/heartbeat/);
    expect(terminated).toEqual([424242]);
    expect(transport.ownedProcess()?.pid).toBe(424242);
    // Re-entry is refused on both paths until the evidence is resolved:
    // launch retries the reclaim first (#766) and still refuses while
    // the outcome is unproven; invoke has no prepared channel.
    await expect(transport.launch()).rejects.toThrow(/could not be reclaimed/);
    await expect(transport.invoke("x.js")).rejects.toThrow(/not prepared/);
    // close() retries the reclaim; a proven outcome clears the evidence.
    outcome = "terminated";
    await transport.close();
    expect(terminated).toEqual([424242, 424242, 424242]);
    expect(transport.ownedProcess()).toBeNull();
  });

  it("close() refuses success when the owned terminate stays unproven", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "still-running" as const }),
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
    });
    await transport.launch();
    // The OS refused the reclaim: close() must not report success — the
    // unconfirmed outcome surfaces as a reclaim-failed verdict and the
    // ownership evidence stays visible for the caller/watchdog (#766).
    await transport.close();
    expect(transport.ownedProcess()?.pid).toBe(424242);
    expect(transport.closureVerdict()).toMatchObject({
      kind: "reclaim-failed",
      pid: 424242,
    });
  });

  it("carries job-object evidence into owned.json and the terminate proof (#730)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest({ os: "windows", arch: "x86_64" }));
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => {
      receiver.beat("26.5", { arch: "x86_64" });
      receiver.pump();
    }, 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const jobOwned = {
      ...ownedProcess,
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    };
    const termExpected: Record<string, unknown>[] = [];
    let ready = false;
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "win32",
      arch: "x64",
      processes: () => [],
      spawnInstance: (options) => {
        expect(ready).toBe(true);
        expect(options.watchdogPid).toBe(1);
        return Promise.resolve(jobOwned);
      },
      terminateInstance: (_pid, options) => {
        termExpected.push({ ...(options?.expected ?? {}) });
        return Promise.resolve({
          pid: jobOwned.pid,
          outcome: "terminated" as const,
        });
      },
      startWatchdog: () => ({
        pid: 1,
        ready: Promise.resolve().then(() => {
          ready = true;
          return true;
        }),
      }),
      pluginArtifact: manifestPath,
    });
    await transport.launch();
    const proof = JSON.parse(
      readFileSync(join(dir, "owned.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(proof).toMatchObject({
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    });
    await transport.close();
    // The reclaim binds the job object — never the bare pid.
    expect(termExpected[0]).toMatchObject({
      jobName: "A8NJob-0123456789abcdef0123456789abcdef",
      jobBirthFileTime: "134116992000000000",
    });
  });

  it("refuses Windows owned launch when the watchdog is disabled", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest({ os: "windows", arch: "x86_64" }));
    let spawns = 0;
    const transport = new InAeReceiverTransport({
      ownedInstance: true, channelDir: dir, platform: "win32", arch: "x64",
      ownedWatchdog: false, pluginArtifact: manifestPath,
      spawnInstance: () => { spawns++; return Promise.resolve(ownedProcess); },
    });
    await expect(transport.launch()).rejects.toThrow(/require the watchdog/);
    expect(spawns).toBe(0);
  });

  it("refuses Windows owned launch and reclaims if job proof cannot be recorded", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest({ os: "windows", arch: "x86_64" }));
    const terminated: number[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true, channelDir: dir, platform: "win32", arch: "x64",
      pluginArtifact: manifestPath, processes: () => [],
      spawnInstance: () => {
        mkdirSync(join(dir, "owned.json"));
        return Promise.resolve({
          ...ownedProcess,
          jobName: "A8NJob-0123456789abcdef0123456789abcdef",
          jobBirthFileTime: "134116992000000000",
        });
      },
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
      terminateInstance: (pid) => {
        terminated.push(pid);
        return Promise.resolve({ pid, outcome: "terminated" as const });
      },
    });
    await expect(transport.launch()).rejects.toThrow(/could not record/);
    expect(terminated).toEqual([ownedProcess.pid]);
    expect(transport.ownedProcess()).toBeNull();
  });

  it("refuses Windows owned launch when watchdog readiness fails", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const manifestPath = join(dir, "A8NReceiver.artifact.json");
    writeJson(manifestPath, testArtifactManifest({ os: "windows", arch: "x86_64" }));
    let spawns = 0;
    const transport = new InAeReceiverTransport({
      ownedInstance: true, channelDir: dir, platform: "win32", arch: "x64",
      pluginArtifact: manifestPath, processes: () => [],
      startWatchdog: () => ({ pid: 123, ready: Promise.reject(new Error("boot failed")) }),
      spawnInstance: () => { spawns++; return Promise.resolve(ownedProcess); },
    });
    await expect(transport.launch()).rejects.toThrow(/did not confirm/);
    expect(spawns).toBe(0);
  });

  it("arms the orphan watchdog on the real spawn path contract (#744)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const watchdogCalls: {
      channelDir: string;
      ownerPid: number;
      ownerStartedAtMs: number | undefined;
    }[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
      startWatchdog: (options) => {
        watchdogCalls.push({
          channelDir: options.channelDir,
          ownerPid: options.ownerPid,
          ownerStartedAtMs: options.ownerStartedAtMs,
        });
        return { pid: 777777, ready: Promise.resolve(true) };
      },
    });
    await transport.launch();
    // #748: the watchdog is armed BEFORE the spawn, bound to the
    // private channel root and this process as owner.
    expect(watchdogCalls).toHaveLength(1);
    expect(watchdogCalls[0]!.channelDir).toBe(dir);
    expect(watchdogCalls[0]!.ownerPid).toBe(process.pid);
    expect(transport.ownedWatchdog()?.pid).toBe(777777);
    await transport.close();
  });

  it("publishes the attributed owned process for the watchdog (#748)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
    });
    await transport.launch();
    const proof = JSON.parse(
      readFileSync(join(dir, "owned.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(proof).toMatchObject({
      v: 1,
      pid: ownedProcess.pid,
      startedAt: ownedProcess.startedAt,
      executable: ownedProcess.executable,
    });
    await transport.close();
  });

  it("passes the owned identity to terminateInstance (#748)", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const termOptions: {
      expected?: { startedAt?: number; executable?: string };
    }[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (_pid, options) => {
        termOptions.push(options ?? {});
        return Promise.resolve({
          pid: ownedProcess.pid,
          outcome: "terminated" as const,
        });
      },
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
    });
    await transport.launch();
    await transport.close();
    expect(termOptions).toHaveLength(1);
    expect(termOptions[0]!.expected).toEqual({
      startedAt: ownedProcess.startedAt,
      executable: ownedProcess.executable,
    });
  });

  it("does not arm the watchdog for a spawnInstance seam without startWatchdog", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
    });
    await transport.launch();
    expect(transport.ownedWatchdog()).toBeNull();
    await transport.close();
  });

  it("ownedWatchdog:false disables the watchdog even with startWatchdog", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    let watchdogCalls = 0;
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      ownedWatchdog: false,
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
      startWatchdog: () => {
        watchdogCalls++;
        return { pid: 1, ready: Promise.resolve(true) };
      },
    });
    await transport.launch();
    expect(watchdogCalls).toBe(0);
    expect(transport.ownedWatchdog()).toBeNull();
    await transport.close();
  });

  it("keeps attached ownership semantics without ownedInstance", { timeout: 30_000 }, async () => {
    const { transport } = await heartbeatOnlyTransport(channelDir());
    expect(transport.ownership().kind).toBe("attached");
    expect(transport.ownedProcess()).toBeNull();
    expect(transport.hostPid()).toBeNull();
    await transport.disconnect();
  });
});

/* ------------------------------------------- channel target binding (#746) */

describe("receiver channel target binding (#746)", () => {
  it("owned launch binds channel.json to the spawned pid+start", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);

    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve({
        pid: 424242,
        startedAt: 1_700_000_000_000,
        executable: "/x/After Effects",
        bundle: "/x.app",
      }),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
    });
    await transport.launch();
    expect(readReceiverChannelMeta(dir)?.target).toEqual({
      pid: 424242,
      startedAt: 1_700_000_000_000,
    });
    await transport.close();
  });

  it("attached launch leaves the channel unbound when no install census resolves", { timeout: 30_000 }, async () => {
    // On hosts without a resolvable AE install (CI), the census cannot
    // name a target: the channel stays unbound — inert by contract —
    // and the fake heartbeat still answers for the transport tests.
    const dir = channelDir();
    const { transport } = await heartbeatOnlyTransport(dir);
    expect(readReceiverChannelMeta(dir)?.target).toBeUndefined();
    await transport.disconnect();
  });
});

describe("owned quarantine auto-stop (#752)", () => {
  const ownedProcess = {
    pid: 424242,
    startedAt: 1_000,
    executable: "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app/Contents/MacOS/After Effects",
    bundle: "/Applications/Adobe After Effects 2026/Adobe After Effects 2026.app",
  };
  const fastGrace = { expiryGraceMs: 0, inFlightDropGraceMs: 40, ownedStopGraceMs: 250 };

  async function ownedWedgedSetup(dir: string) {
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const terminated: {
      pid: number;
      expected: { startedAt?: number; executable?: string } | undefined;
    }[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid, options) => {
        terminated.push({ pid, expected: options?.expected });
        return Promise.resolve({ pid, outcome: "terminated" as const });
      },
      startWatchdog: () => ({ pid: 1, ready: Promise.resolve(true) }),
      ...fastGrace,
    });
    await transport.launch();
    return { transport, receiver, terminated };
  }

  async function publishWedgedJob(
    transport: InAeReceiverTransport,
    session: string,
    receiver: FakeReceiver,
    id: string,
  ) {
    const p = createEntryLayout(session, id);
    writeRequestFile(p, id);
    writeFileSync(p.entryPath, "x", "utf-8");
    await transport.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump(false)).toBe(1);
    return p;
  }

  it("stops the owned instance after quarantine when no terminal record lands", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const { transport, receiver, terminated } = await ownedWedgedSetup(dir);
    await publishWedgedJob(transport, session, receiver, "wedge-owned");

    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    // The bounded late-terminal window passes with no recovery proof.
    await waitFor(() => terminated.length === 1, "owned stop", 5_000);
    expect(terminated[0]!.pid).toBe(ownedProcess.pid);
    expect(terminated[0]!.expected).toEqual({
      startedAt: ownedProcess.startedAt,
      executable: ownedProcess.executable,
    });
    // The transport no longer claims the process; close() must not
    // signal it a second time.
    expect(transport.ownedProcess()).toBeNull();
    await transport.close();
    expect(terminated).toHaveLength(1);
  });

  it("cancels the owned stop when a terminal record lands inside the grace", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const { transport, receiver, terminated } = await ownedWedgedSetup(dir);
    await publishWedgedJob(transport, session, receiver, "wedge-late-owned");

    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    // The wedged script finishes during the stop window: the
    // channel-bound terminal record is the recovery proof.
    writeJson(join(dir, "outbox", "wedge-late-owned.state.json"), {
      v: 1, id: "wedge-late-owned",
      channel: readReceiverChannelMeta(dir)?.channel,
      state: "done", at: Date.now(),
    });
    await waitFor(() => transport.quarantine() === null, "late recovery", 5_000);
    // Well past ownedStopGraceMs: the stop was cancelled, not fired.
    await sleep(500);
    expect(terminated).toHaveLength(0);
    expect(transport.ownedProcess()?.pid).toBe(ownedProcess.pid);
    await transport.close();
    expect(terminated).toHaveLength(1);
  });

  it("never stops anything on the attached route", { timeout: 30_000 }, async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const terminated: number[] = [];
    const transport = new InAeReceiverTransport({
      channelDir: dir,
      platform: "darwin",
      terminateInstance: (pid) => {
        terminated.push(pid);
        return Promise.resolve({ pid, outcome: "terminated" as const });
      },
      ...fastGrace,
    });
    await transport.launch();
    const p = createEntryLayout(session, "wedge-attached");
    writeRequestFile(p, "wedge-attached");
    writeFileSync(p.entryPath, "x", "utf-8");
    await transport.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump(false)).toBe(1);

    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    await sleep(500);
    expect(terminated).toHaveLength(0);
    await transport.disconnect();
    expect(terminated).toHaveLength(0);
  });

  it("keeps ownership evidence and reports reclaim-failed when the owned stop cannot confirm termination (#766)", async () => {
    const dir = channelDir();
    const session = sessionRoot();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "still-running" as const }),
      ...fastGrace,
    });
    await transport.launch();
    const p = createEntryLayout(session, "wedge-still");
    writeRequestFile(p, "wedge-still");
    writeFileSync(p.entryPath, "x", "utf-8");
    await transport.invoke(p.entryPath, { deadline: performance.now() + 500 });
    expect(receiver.pump(false)).toBe(1);

    await waitFor(() => transport.quarantine() !== null, "quarantine", 5_000);
    // The bounded stop window fires; the OS refuses to confirm.
    await waitFor(
      () => transport.closureVerdict().kind === "reclaim-failed",
      "reclaim-failed verdict",
      5_000,
    );
    // Evidence is retained, not cleared ahead of confirmation.
    expect(transport.ownedProcess()?.pid).toBe(ownedProcess.pid);
    expect(transport.closureVerdict()).toMatchObject({
      kind: "reclaim-failed",
      pid: ownedProcess.pid,
    });
    // Relaunch refuses while the old instance may still be running.
    await expect(transport.launch()).rejects.toThrow(/could not be reclaimed/);
    await transport.disconnect();
    expect(transport.closureVerdict()).toMatchObject({
      kind: "reclaim-failed",
      pid: ownedProcess.pid,
    });
  });

  it("retains the owned process when disconnect cannot confirm termination (#766)", async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "still-running" as const }),
    });
    await transport.launch();
    await transport.close();
    expect(transport.ownedProcess()?.pid).toBe(ownedProcess.pid);
    expect(transport.closureVerdict()).toMatchObject({
      kind: "reclaim-failed",
      pid: ownedProcess.pid,
    });
    // Once the census proves the pid gone, the next launch proceeds.
    const recovered = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
    });
    await recovered.launch();
    await recovered.close();
  });

  it("refuses a fresh owned launch while a reclaim-failed instance may still run (#766)", async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    const first = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "still-running" as const }),
    });
    await first.launch();
    await first.close();
    // The reclaim was never confirmed: the verdict is evidence, and
    // owned.json still names the possibly-live instance.
    expect(first.closureVerdict()).toMatchObject({ kind: "reclaim-failed" });

    // A NEW transport on the same channel must not treat that as
    // success: while the census still proves the recorded pid live,
    // launch refuses before arming a watchdog or spawning.
    let spawned = 0;
    const second = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      processes: () => [
        {
          pid: ownedProcess.pid,
          startedAt: ownedProcess.startedAt,
          executable: ownedProcess.executable,
        },
      ],
      spawnInstance: () => {
        spawned++;
        return Promise.resolve(ownedProcess);
      },
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
    });
    await expect(second.launch()).rejects.toThrow(/still running/);
    expect(spawned).toBe(0);

    // Once the census proves the pid gone, the channel is usable again.
    const third = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      processes: () => [],
      spawnInstance: () => Promise.resolve(ownedProcess),
      terminateInstance: (pid) =>
        Promise.resolve({ pid, outcome: "terminated" as const }),
    });
    await third.launch();
    await third.close();
    clearInterval(beatTimer);
  });

  it("refuses to spawn when the orphan watchdog cannot be armed (#766)", async () => {
    const dir = channelDir();
    let spawned = 0;
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => {
        spawned++;
        return Promise.resolve(ownedProcess);
      },
      startWatchdog: () => {
        throw new Error("watchdog spawn failed");
      },
    });
    await expect(transport.launch()).rejects.toThrow(/watchdog/);
    expect(spawned).toBe(0);
  });

  it("refuses to spawn when the watchdog never confirms it started (#766)", async () => {
    const dir = channelDir();
    // A pid without a readiness record is NOT a running reclaimer:
    // exec can fail after spawn returns. Both unconfirmed shapes —
    // no pid, and a pid whose ready promise resolves false — must
    // leave After Effects unspawned.
    // Pids far above every platform's pid_max can never name a real
    // process, so the best-effort SIGKILL is a guaranteed no-op.
    for (const watchdog of [
      { pid: undefined, ready: Promise.resolve(false) },
      { pid: 999999999, ready: Promise.resolve(false) },
      { pid: 999999998, ready: Promise.reject(new Error("poll failed")) },
    ]) {
      let spawned = 0;
      const transport = new InAeReceiverTransport({
        ownedInstance: true,
        channelDir: dir,
        platform: "darwin",
        spawnInstance: () => {
          spawned++;
          return Promise.resolve(ownedProcess);
        },
        startWatchdog: () => watchdog,
      });
      await expect(transport.launch()).rejects.toThrow(/did not confirm/);
      expect(spawned).toBe(0);
      await transport.disconnect();
    }
  });

  it("reclaims the spawned instance and refuses delivery when the owned record cannot be written (#766)", async () => {
    const dir = channelDir();
    const receiver = startFakeReceiver(dir);
    const beatTimer = setInterval(() => receiver.beat(), 5);
    beatTimer.unref?.();
    timers.push(beatTimer);
    // owned.json as a directory: the proof write fails deterministically.
    mkdirSync(join(dir, "owned.json"));

    let spawned = 0;
    const terminated: number[] = [];
    const transport = new InAeReceiverTransport({
      ownedInstance: true,
      channelDir: dir,
      platform: "darwin",
      spawnInstance: () => {
        spawned++;
        return Promise.resolve(ownedProcess);
      },
      terminateInstance: (pid) => {
        terminated.push(pid);
        return Promise.resolve({ pid, outcome: "still-running" as const });
      },
    });
    // No delivery on an instance no reclaimer can prove; the spawned
    // process is reclaimed through the identity-bound path, and an
    // unconfirmed reclaim keeps the evidence.
    await expect(transport.launch()).rejects.toThrow(/could not record/);
    expect(spawned).toBe(1);
    expect(terminated).toEqual([ownedProcess.pid]);
    expect(transport.ownedProcess()?.pid).toBe(ownedProcess.pid);
    expect(transport.closureVerdict()).toMatchObject({
      kind: "reclaim-failed",
      pid: ownedProcess.pid,
    });
    // The channel was never bound to the spawned pid.
    expect(readReceiverChannelMeta(dir)?.target).toBeUndefined();
    await transport.disconnect();
  });
});
