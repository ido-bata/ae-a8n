/**
 * Unit tests for the in-AE receiver file channel (#728): prepare,
 * privacy verdicts, heartbeat parsing, job publish/status. The
 * transport-level contract lives in transport.test.ts.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HostUnavailableError } from "../../src/driver/core.js";
import {
  bindReceiverChannelTarget,
  defaultReceiverChannelDir,
  heartbeatMatches,
  prepareReceiverChannel,
  publishReceiverJob,
  readReceiverArtifactManifest,
  readReceiverChannelMeta,
  readReceiverHeartbeat,
  readReceiverJobStatus,
  readReceiverLedger,
  receiverJobPath,
  receiverJobStatePath,
  removeReceiverLedgerEntry,
  revokeReceiverChannel,
  rotateReceiverChannel,
  upsertReceiverLedgerEntry,
} from "../../src/driver/receiver/channel.js";

const dirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

describe("prepareReceiverChannel", () => {
  it("creates the private layout and a valid channel.json", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    expect(prepared.root).toBe(root);
    expect(prepared.channel).toMatch(/^rc[0-9a-f]{16}$/);
    expect(prepared.token).toMatch(/^[0-9a-f]{64}$/);

    if (process.platform !== "win32") {
      // POSIX mode bits; Windows privacy is the icacls verdict instead.
      for (const dir of [root, prepared.inbox, prepared.outbox]) {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
      }
    }
    const meta = readReceiverChannelMeta(root);
    expect(meta?.channel).toBe(prepared.channel);
    expect(meta?.token).toBe(prepared.token);
    expect(meta?.revoked).toBeUndefined();
  });

  it("rotates channel and token on every prepare", () => {
    const root = tmpDir("a8n-rx-chan-");
    const first = prepareReceiverChannel(root);
    const second = prepareReceiverChannel(root);
    expect(second.channel).not.toBe(first.channel);
    expect(second.token).not.toBe(first.token);
  });

  it("defaults to ~/.ae-a8n/receiver", () => {
    expect(defaultReceiverChannelDir("/home/u")).toBe(
      join("/home/u", ".ae-a8n", "receiver"),
    );
  });

  it.skipIf(process.platform === "win32")(
    "refuses a channel root that is group/other accessible",
    () => {
    const root = tmpDir("a8n-rx-chan-");
    mkdirSync(join(root, "inbox"), { recursive: true });
    chmodSync(root, 0o755);
    expect(() => prepareReceiverChannel(root)).toThrow(HostUnavailableError);
    expect(() => prepareReceiverChannel(root)).toThrow(/private/);
  });
});

describe("revokeReceiverChannel", () => {
  it("marks channel.json revoked without rotating credentials", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    revokeReceiverChannel(prepared);
    const meta = readReceiverChannelMeta(root);
    expect(meta?.revoked).toBe(true);
    expect(meta?.channel).toBe(prepared.channel);
    expect(meta?.token).toBe(prepared.token);
  });

  it("is generation-CAS: a stale prepared cannot revoke a newer channel (#740)", () => {
    const root = tmpDir("a8n-rx-chan-");
    const first = prepareReceiverChannel(root);
    const second = prepareReceiverChannel(root);
    // The first session's close must not revoke what the second owns.
    expect(revokeReceiverChannel(first)).toBe(false);
    expect(readReceiverChannelMeta(root)?.revoked).toBeUndefined();
    expect(revokeReceiverChannel(second)).toBe(true);
    expect(readReceiverChannelMeta(root)?.revoked).toBe(true);
    // Already-revoked is not re-written.
    expect(revokeReceiverChannel(second)).toBe(false);
  });
});

describe("rotateReceiverChannel (#740)", () => {
  it("rotates credentials in place and refuses a stale generation", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    const rotated = rotateReceiverChannel(prepared);
    expect(rotated.channel).not.toBe(prepared.channel);
    expect(rotated.token).not.toBe(prepared.token);
    expect(rotated.root).toBe(root);
    expect(rotated.leaseNonce).toBe(prepared.leaseNonce);
    const meta = readReceiverChannelMeta(root);
    expect(meta?.channel).toBe(rotated.channel);
    expect(meta?.revoked).toBeUndefined();
    // The pre-rotation credentials are dead: neither revoke nor a
    // second rotate may act on them.
    expect(revokeReceiverChannel(prepared)).toBe(false);
    expect(() => rotateReceiverChannel(prepared)).toThrow(/changed underneath/);
    expect(rotateReceiverChannel(rotated).channel).not.toBe(rotated.channel);
  });

  it("carries the process target across rotation (#746)", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    bindReceiverChannelTarget(prepared, { pid: 4242, startedAt: 1_700_000_000_000 });
    const rotated = rotateReceiverChannel(prepared);
    expect(readReceiverChannelMeta(root)?.target).toEqual({
      pid: 4242,
      startedAt: 1_700_000_000_000,
    });
    expect(rotated.channel).not.toBe(prepared.channel);
  });
});

describe("bindReceiverChannelTarget (#746)", () => {
  it("writes the target and leaves an unbound channel targetless", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    // prepare alone never binds: the plug-in contract is inert until
    // the driver proves which process it intends to drive.
    expect(readReceiverChannelMeta(root)?.target).toBeUndefined();
    bindReceiverChannelTarget(prepared, { pid: 4242, startedAt: 1_700_000_000_000 });
    const meta = readReceiverChannelMeta(root);
    expect(meta?.target).toEqual({ pid: 4242, startedAt: 1_700_000_000_000 });
    expect(meta?.channel).toBe(prepared.channel);
    expect(meta?.token).toBe(prepared.token);
  });

  it("is generation-CAS and refuses revoked or foreign channels", () => {
    const root = tmpDir("a8n-rx-chan-");
    const first = prepareReceiverChannel(root);
    const second = prepareReceiverChannel(root);
    // A stale session cannot bind over the live generation.
    expect(() =>
      bindReceiverChannelTarget(first, { pid: 1, startedAt: 1 }),
    ).toThrow(/changed underneath/);
    expect(readReceiverChannelMeta(root)?.target).toBeUndefined();
    bindReceiverChannelTarget(second, { pid: 2, startedAt: 2 });
    // Nor can it rebind once revoked.
    revokeReceiverChannel(second);
    expect(() =>
      bindReceiverChannelTarget(second, { pid: 3, startedAt: 3 }),
    ).toThrow(/changed underneath/);
  });

  it("rejects malformed targets", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    expect(() =>
      bindReceiverChannelTarget(prepared, { pid: 0, startedAt: 1 }),
    ).toThrow(HostUnavailableError);
    expect(() =>
      bindReceiverChannelTarget(prepared, { pid: 1.5, startedAt: 1 }),
    ).toThrow(HostUnavailableError);
    expect(() =>
      bindReceiverChannelTarget(prepared, { pid: 1, startedAt: Number.NaN }),
    ).toThrow(HostUnavailableError);
  });

  it("a malformed target in channel.json fails closed on read", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    bindReceiverChannelTarget(prepared, { pid: 7, startedAt: 9 });
    const metaPath = join(root, "channel.json");
    const raw = JSON.parse(readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
    writeJson(metaPath, { ...raw, target: { pid: "seven" } });
    expect(() => readReceiverChannelMeta(root)).toThrow(/invalid receiver channel target/);
  });
});

describe("channel lease (#740)", () => {
  it("refuses a live foreign owner and reclaims a stale lease", () => {
    const root = tmpDir("a8n-rx-chan-");
    prepareReceiverChannel(root);
    const leasePath = join(root, "lease.json");
    const lease = JSON.parse(readFileSync(leasePath, "utf-8")) as Record<
      string,
      unknown
    >;
    // A live process (the test runner's parent) holding an unexpired
    // lease excludes every other owner. pid-liveness probing is
    // POSIX-flavoured; where signal 0 cannot prove the parent alive
    // the stale-lease path below still runs.
    let ppidAlive = true;
    try {
      process.kill(process.ppid, 0);
    } catch {
      ppidAlive = false;
    }
    writeJson(leasePath, {
      ...lease,
      pid: process.ppid,
      expiresAt: Date.now() + 60_000,
    });
    if (ppidAlive) {
      expect(() => prepareReceiverChannel(root)).toThrow(/leased by live owner/);
    }
    // An expired lease is reclaimed.
    writeJson(leasePath, {
      ...lease,
      pid: process.ppid,
      expiresAt: Date.now() - 1,
    });
    expect(() => prepareReceiverChannel(root)).not.toThrow();
  });
});

describe("receiver job ledger (#740)", () => {
  const entry = {
    v: 1,
    id: "req-ledger-1",
    channel: "rc0123456789abcdef",
    instance: "rinstance-1",
    phase: "sent" as const,
    recordedAt: 1_700_000_000_000,
    resultPath: "/tmp/outbox/req-ledger-1.result.json",
  };

  it("round-trips entries and replaces by (id, channel)", () => {
    const root = tmpDir("a8n-rx-chan-");
    prepareReceiverChannel(root);
    expect(readReceiverLedger(root).entries).toEqual([]);
    upsertReceiverLedgerEntry(root, entry);
    upsertReceiverLedgerEntry(root, { ...entry, phase: "claimed" });
    upsertReceiverLedgerEntry(root, { ...entry, id: "req-ledger-2", channel: "rcffffffffffffffff" });
    const ledger = readReceiverLedger(root);
    expect(ledger.entries).toHaveLength(2);
    expect(ledger.entries.find((e) => e.id === "req-ledger-1")).toMatchObject({
      phase: "claimed",
      instance: "rinstance-1",
      resultPath: entry.resultPath,
    });
    removeReceiverLedgerEntry(root, "req-ledger-1", "rc0123456789abcdef");
    expect(readReceiverLedger(root).entries.map((e) => e.id)).toEqual([
      "req-ledger-2",
    ]);
  });

  it("throws on a malformed ledger instead of ignoring it", () => {
    const root = tmpDir("a8n-rx-chan-");
    prepareReceiverChannel(root);
    writeJson(join(root, "ledger.json"), { v: 1, entries: [{ v: 1 }] });
    expect(() => readReceiverLedger(root)).toThrow(HostUnavailableError);
  });
});

describe("heartbeat", () => {
  const beat = {
    v: 1,
    kind: "in-ae-receiver",
    protocol: 1,
    instance: "rinstance-1",
    channel: "rc0123456789abcdef",
    pluginId: 7,
    aeVersion: "26.5",
    lastTick: 1_700_000_000_000,
    pollMs: 100,
  };

  it("parses a well-formed heartbeat and matches its channel", () => {
    const root = tmpDir("a8n-rx-chan-");
    prepareReceiverChannel(root);
    writeJson(join(root, "state.json"), { ...beat, channel: readReceiverChannelMeta(root)!.channel });
    const parsed = readReceiverHeartbeat(root);
    expect(parsed?.instance).toBe("rinstance-1");
    expect(parsed?.aeVersion).toBe("26.5");
    expect(heartbeatMatches(parsed, { channel: parsed!.channel, token: "x".repeat(64) })).toBe(true);
    expect(heartbeatMatches(parsed, { channel: "rcother", token: "x".repeat(64) })).toBe(false);
    expect(readReceiverHeartbeat(root)).not.toBeNull();
  });

  it("returns null for absent, malformed, or wrong-kind state.json", () => {
    const root = tmpDir("a8n-rx-chan-");
    prepareReceiverChannel(root);
    expect(readReceiverHeartbeat(root)).toBeNull();
    writeJson(join(root, "state.json"), { v: 1, kind: "in-ae-dispatcher" });
    expect(readReceiverHeartbeat(root)).toBeNull();
    writeJson(join(root, "state.json"), "not json at all");
    expect(readReceiverHeartbeat(root)).toBeNull();
  });
});

describe("job publish and status", () => {
  it("publishes a job file privately and refuses a second publish", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    const jobPath = receiverJobPath(prepared, "req-1");
    publishReceiverJob(prepared, "req-1", { v: 1, id: "req-1" });
    if (process.platform !== "win32") {
      expect(statSync(jobPath).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(jobPath, "utf-8"))).toMatchObject({ id: "req-1" });
    expect(() => publishReceiverJob(prepared, "req-1", { v: 1 })).toThrow(/already exists/);
  });

  it("rejects request ids outside the contract", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    expect(() => receiverJobPath(prepared, "../escape")).toThrow(HostUnavailableError);
    expect(() => receiverJobPath(prepared, "")).toThrow(HostUnavailableError);
    expect(() => receiverJobStatePath(prepared, "a/b")).toThrow(HostUnavailableError);
  });

  it("reads the plug-in's state record and ignores mismatched ones", () => {
    const root = tmpDir("a8n-rx-chan-");
    const prepared = prepareReceiverChannel(root);
    expect(readReceiverJobStatus(prepared, "req-9")).toBeNull();

    writeJson(join(prepared.outbox, "req-9.state.json"), {
      v: 1, id: "req-9", channel: prepared.channel,
      state: "claimed", at: 123,
    });
    expect(readReceiverJobStatus(prepared, "req-9")).toMatchObject({
      state: "claimed",
      channel: prepared.channel,
    });

    // A state record naming a different id is not this job's verdict.
    writeJson(join(prepared.outbox, "req-9.state.json"), {
      v: 1, id: "other", state: "done", at: 124,
    });
    expect(readReceiverJobStatus(prepared, "req-9")).toBeNull();
  });
});

describe("readReceiverArtifactManifest (#729)", () => {
  const valid = {
    v: 1,
    name: "A8NReceiver",
    os: "darwin",
    arch: process.arch,
    pluginVersion: "0.8.0",
    buildId: "deadbeef",
    protocol: 1,
    executableSha256: "ab".repeat(32),
    builtAt: 1_700_000_000_000,
  };

  it("reads a well-formed manifest", () => {
    const dir = tmpDir("a8n-rx-artifact-");
    const path = join(dir, "A8NReceiver.artifact.json");
    writeJson(path, valid);
    expect(readReceiverArtifactManifest(path)).toMatchObject({
      pluginVersion: "0.8.0",
      executableSha256: "ab".repeat(32),
    });
  });

  it("throws on a missing file and on malformed content", () => {
    const dir = tmpDir("a8n-rx-artifact-");
    expect(() => readReceiverArtifactManifest(join(dir, "none.json"))).toThrow(
      HostUnavailableError,
    );
    const bad = join(dir, "bad.json");
    writeJson(bad, { ...valid, executableSha256: "not-hex" });
    expect(() => readReceiverArtifactManifest(bad)).toThrow(/invalid receiver artifact manifest/);
    const wrongName = join(dir, "wrong.json");
    writeJson(wrongName, { ...valid, name: "Other" });
    expect(() => readReceiverArtifactManifest(wrongName)).toThrow(/invalid/);
    const wrongProtocol = join(dir, "proto.json");
    writeJson(wrongProtocol, { ...valid, protocol: 2 });
    expect(() => readReceiverArtifactManifest(wrongProtocol)).toThrow(/invalid/);
  });
});
