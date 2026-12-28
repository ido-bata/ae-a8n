import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { expect, it } from "vitest";
import { SyntheticTarget, type SyntheticAttempt, type SyntheticAudit } from "../../src/testing/target.js";

const zero = { job: 0, owner: 0, powershell: 0, watcher: 0, helpers: 0, windows: 0, ports: 0, leases: 0 };

it.each(["late", "disconnect", "violation"])("never releases a managed generation after %s", async fault => {
  const root = resolve(".tmp", "runs", randomUUID());
  let live = true;
  const manager = () => new SyntheticTarget(root, attempt => Promise.resolve({
    attempt, remaining: zero, complete: true, protectedUnchanged: true,
    deadlines: fault === "violation" ? "violated" : "met",
  }), async attempt => {
    if (fault === "late") await new Promise(resolve => setTimeout(resolve, 350));
    if (fault === "disconnect") live = false;
    return attempt;
  });
  const target = manager();
  const attempt = target.acquire("bounded", "a".repeat(64), {
    until: performance.now() + 250, live: () => live, closed: () => true,
  });
  await expect(target.reconcile(attempt, 5000)).rejects.toThrow(/deadline|supervision/i);
  await expect(manager().reconcile(attempt)).rejects.toThrow(/lost supervisor/);
  expect(() => manager().acquire("other", "b".repeat(64))).toThrow(/EEXIST/);
});
const source = readFileSync(new URL("../../src/testing/target.ts", import.meta.url), "utf8");
const compiled = transpileModule(source, {
  compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2023 },
}).outputText;

it("keeps an observer timeout quarantined across restart and ignores its late result", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  let reply!: (audit: SyntheticAudit) => void;
  const stalled = new Promise<SyntheticAudit>(resolve => { reply = resolve; });
  const target = new SyntheticTarget(root, () => stalled, () => Promise.resolve(null));
  const attempt = target.acquire("lost", "a".repeat(64));
  const clean: SyntheticAudit = {
    attempt, complete: true, remaining: zero, deadlines: "met", protectedUnchanged: true,
  };
  await expect(target.reconcile(attempt, 25)).rejects.toThrow(/deadline/);
  reply(clean);
  let qualified: SyntheticAttempt | null = null;
  const restart = () => new SyntheticTarget(root, () => Promise.resolve(clean), () => Promise.resolve(qualified));
  await expect(restart().reconcile(attempt)).rejects.toThrow(/Requalification/);
  expect(() => restart().acquire("other", "b".repeat(64))).toThrow();
  qualified = { ...attempt, nonce: randomUUID() };
  await expect(restart().reconcile(attempt)).rejects.toThrow(/Requalification/);
  qualified = attempt;
  await restart().reconcile(attempt);
  expect(restart().acquire("fresh", "b".repeat(64)).generation).not.toBe(attempt.generation);
});

it("fences two runner processes across checkout copies and survives loss of the winner", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  const store = join(root, "target");
  const run = async (name: string, candidate: string) => {
    const cwd = join(root, name);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "target.mjs"), compiled);
    const script = `
      import { SyntheticTarget } from "./target.mjs";
      const target = new SyntheticTarget(process.argv[1]);
      try {
        console.log(JSON.stringify(target.acquire(process.argv[2], process.argv[3])));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        console.log("null");
      }
    `;
    const { stdout } = await promisify(execFile)(process.execPath,
      ["--input-type=module", "-e", script, store, name, candidate], { cwd, timeout: 5000 });
    return JSON.parse(stdout) as SyntheticAttempt | null;
  };
  const results = await Promise.all([run("direct", "a".repeat(64)), run("runner", "b".repeat(64))]);
  const winners = results.filter((value): value is SyntheticAttempt => value !== null);
  expect(winners).toHaveLength(1);
  const winner = winners[0]!;
  expect(await run("other-alias", "c".repeat(64))).toBeNull();
  let audit: SyntheticAudit = {
    attempt: winner, complete: true, protectedUnchanged: true, remaining: zero, deadlines: "unknown",
  };
  let qualified: SyntheticAttempt | null = null;
  const restart = () => new SyntheticTarget(store, () => Promise.resolve(audit), () => Promise.resolve(qualified));
  await expect(restart().reconcile(winner)).rejects.toThrow(/Requalification/);
  qualified = winner;
  for (const key of Object.keys(zero)) {
    audit = { ...audit, remaining: { ...zero, [key]: 1 } };
    await expect(restart().reconcile(winner)).rejects.toThrow(/closure/);
  }
  audit = { ...audit, remaining: zero, complete: false };
  await expect(restart().reconcile(winner)).rejects.toThrow(/closure/);
  audit = { ...audit, complete: true, protectedUnchanged: false };
  await expect(restart().reconcile(winner)).rejects.toThrow(/closure/);
  expect(await run("other-alias", "c".repeat(64))).toBeNull();
  audit = { ...audit, protectedUnchanged: true };
  await restart().reconcile(winner);
  const next = await run("runner", "b".repeat(64));
  expect(next).not.toBeNull();
  await expect(restart().reconcile(winner)).rejects.toThrow(/Stale/);
  await expect(restart().reconcile(next!)).rejects.toThrow(/closure/);
  console.info({ winner, next });
}, 30_000);

it("keeps admission closed during audit and on damaged state, without blocking a second target", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  const pending = join(root, "pending");
  const other = new SyntheticTarget(`${root}-other`, () => Promise.reject(new Error()), () => Promise.resolve(null));
  const target = new SyntheticTarget(root, () => {
    expect(() => target.acquire("competing", "b".repeat(64))).toThrow();
    other.acquire("unrelated", "c".repeat(64));
    return Promise.reject(new Error("observer disconnected"));
  }, () => Promise.resolve(null));
  const attempt = target.acquire("original", "a".repeat(64));
  await expect(target.reconcile(attempt)).rejects.toThrow("observer disconnected");
  writeFileSync(pending, "{");
  await expect(target.reconcile(attempt)).rejects.toThrow(/Stale/);
  expect(() => target.acquire("retry", "b".repeat(64))).toThrow();
});
