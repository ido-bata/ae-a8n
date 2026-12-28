import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { SyntheticProbeAuthority, type SyntheticPlan } from "../../src/testing/probe.js";
import { SyntheticTarget } from "../../src/testing/target.js";

const plan: SyntheticPlan = {
  schema: "ae-a8n.synthetic-probe/v1", operation: "fake.version", target: "fixture",
  resource: "fixed", candidate: "a".repeat(64), runner: "b".repeat(64), tMs: 8000, dMs: 10000,
};

it("binds the original deadline and consumes a delegation once without reopening the target", () => {
  const target = new SyntheticTarget(resolve(".tmp", "runs", randomUUID()),
    () => Promise.reject(new Error("offline")), () => Promise.resolve(null));
  const authority = new SyntheticProbeAuthority(target, plan);
  for (const change of [{ target: "elsewhere" }, { runner: "c".repeat(64) }, { resource: "alias" }]) {
    expect(() => authority.acquire("other", { ...plan, ...change })).toThrow(/scope/);
  }
  const grant = authority.acquire("parent", plan);
  for (const change of [{ nonce: randomUUID() }, { generation: randomUUID() },
    { startedMs: grant.startedMs + 1 }, { tMs: 9000 }, { dMs: 11000 }, { job: "other" }]) {
    expect(() => authority.inherit({ ...grant, ...change })).toThrow(/foreign/);
  }
  expect(authority.inherit(structuredClone(grant))).toEqual(grant);
  expect(() => authority.inherit(grant)).toThrow(/Stale/);
  expect(() => new SyntheticProbeAuthority(target, plan).acquire("next", plan)).toThrow(/EEXIST/);
});

it("keeps a target fenced after IPC loss until the outer parent observes both child handles close", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  // Only the two direct children and their IPC channels are real resources.
  // The fixed workload has no AE session. Its other census fields are simulated.
  function start(role: string) {
    const child = spawn(process.execPath, ["-e", `
      setTimeout(() => process.exit(41), 4000);
      process.stdin.once("data", () => process.exit(0));
      process.send("ready", () => process.disconnect());
    `], { stdio: ["pipe", "ignore", "ignore", "ipc"] });
    const input = child.stdin;
    if (!input) throw new Error("Missing fixture control pipe");
    const disconnected = once(child, "disconnect");
    let closed = false;
    const completion = once(child, "close").then(([code]) => {
      closed = true;
      console.log({ role, pid: child.pid, code, elapsedMs: performance.now() - started });
      return code as number;
    });
    return { disconnected, completion, stop: () => input.end("finish"),
      residual: () => closed && !child.connected ? 0 : 1 };
  }
  const started = performance.now();
  const owner = start("owner");
  const watcher = start("observer");
  const manager = () => new SyntheticTarget(root, attempt => Promise.resolve({
    attempt, complete: true, protectedUnchanged: true, deadlines: "unknown",
    remaining: { job: 0, owner: owner.residual(), watcher: watcher.residual(),
      powershell: 0, helpers: 0, windows: 0, ports: 0, leases: 0 },
  }), attempt => Promise.resolve(attempt));
  const attempt = manager().acquire("first", plan.candidate);
  await Promise.all([owner.disconnected, watcher.disconnected]);
  await expect(manager().reconcile(attempt)).rejects.toThrow(/closure/);
  owner.stop();
  expect(await owner.completion).toBe(0);
  await expect(manager().reconcile(attempt)).rejects.toThrow(/closure/);
  expect(() => manager().acquire("other", plan.candidate)).toThrow(/EEXIST/);
  watcher.stop();
  expect(await watcher.completion).toBe(0);
  await manager().reconcile(attempt);
  expect(manager().acquire("next", plan.candidate).generation).not.toBe(attempt.generation);
}, 10000);
