import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import type * as os from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectOracleTarget } from "../../scripts/realhost-oracle/admission.mjs";
import { refuseUncontainedMacHost, RouteAdmissionError } from "../../src/admission/gate.js";
import { reserveMacTarget } from "../../src/admission/mac-lease.js";

vi.mock("node:os", async (original) => ({
  ...await original<typeof os>(),
  userInfo: vi.fn(),
}));

type Job = Parameters<typeof reserveMacTarget>[1];
const now = () => Number(process.hrtime.bigint()) / 1e6;

describe.skipIf(process.platform === "win32")("cooperating macOS target reservations", () => {
  let home: string;
  let root: string;
  let first: string;
  let second: string;
  let third: string;

  function job(overrides: Partial<Job> = {}): Job {
    const start = now();
    return {
      candidate: "a".repeat(64), generation: "generation-1", session: "session-1",
      operations: ["version"], protectedTargets: [],
      terminateAt: start + 30_000, clearAt: start + 35_000,
      ...overrides,
    };
  }

  function pending(path: string): string {
    const { dev, ino } = statSync(path, { bigint: true });
    return join(root, `${dev}-${ino}.pending`);
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "mac-lease-test-"));
    root = join(home, ".ae-a8n-mac-leases");
    first = join(home, "first");
    second = join(home, "second");
    third = join(home, "third");
    for (const path of [first, second, third]) writeFileSync(path, "inert executable fixture", { mode: 0o700 });
    vi.mocked(userInfo).mockReset().mockReturnValue({
      homedir: home, uid: process.geteuid!(), gid: process.getegid!(), shell: "/bin/sh", username: "fixture",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("publishes one immutable pending record per physical target, outside the caller's HOME override", () => {
    const alternate = join(home, "alternate");
    mkdirSync(alternate);
    vi.stubEnv("HOME", alternate);
    const input = job({ protectedTargets: [third] });
    const record = reserveMacTarget(first, input);
    expect(record).toMatchObject({
      ...input, state: "pending", uid: process.geteuid!(),
      target: { path: realpathSync(first) }, protectedTargets: [{ path: realpathSync(third) }],
    });
    expect(readFileSync(pending(first), "utf8")).toBe(JSON.stringify(record));
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(pending(first)).mode & 0o777).toBe(0o400);
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.operations)).toBe(true);
    expect(Object.isFrozen(record.protectedTargets)).toBe(true);
    expect(reserveMacTarget(second, job({ protectedTargets: [third] })).state).toBe("pending");
    expect(readdirSync(root)).toHaveLength(2);
    expect(readdirSync(alternate)).toEqual([]);
  });

  it("denies symlink and hardlink aliases of the same file", () => {
    const alias = join(home, "alias");
    const hardlink = join(home, "hardlink");
    symlinkSync(first, alias);
    linkSync(first, hardlink);
    const record = reserveMacTarget(alias, job());
    expect(() => reserveMacTarget(first, job())).toThrow(/pending claims are retained/);
    expect(() => reserveMacTarget(hardlink, job())).toThrow(/pending claims are retained/);
    expect(readFileSync(pending(first), "utf8")).toBe(JSON.stringify(record));
    expect(readdirSync(root)).toHaveLength(1);
  });

  it("never reclaims an expired claim, including across session and generation changes", () => {
    vi.useFakeTimers({ toFake: ["hrtime"] });
    reserveMacTarget(first, job());
    const old = readFileSync(pending(first), "utf8");
    vi.advanceTimersByTime(40_000);
    expect(() => reserveMacTarget(first, job({ generation: "generation-2", session: "other" }))).toThrow(/retained/);
    expect(readFileSync(pending(first), "utf8")).toBe(old);
  });

  it("retains a fully published claim if the deadline expires during publication", () => {
    const path = pending(first);
    vi.spyOn(process.hrtime, "bigint").mockImplementation(() => existsSync(path) ? 50_000_000_000n : 1n);
    expect(() => reserveMacTarget(first, job())).toThrow(/retained/);
    const record: unknown = JSON.parse(readFileSync(path, "utf8"));
    expect(record).toMatchObject({ state: "pending", generation: "generation-1" });
    expect(() => reserveMacTarget(first, job({ generation: "generation-2" }))).toThrow(/retained/);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(record);
  });

  it("does not replace damaged state or assume another target's protected set", () => {
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(pending(first), "{", { mode: 0o400 });
    expect(() => reserveMacTarget(first, job())).toThrow(/retained/);
    expect(() => reserveMacTarget(second, job())).toThrow(/retained/);
    expect(readFileSync(pending(first), "utf8")).toBe("{");
    expect(readdirSync(root)).toHaveLength(1);
  });

  it("refuses a protected alias and conflicts with pending reservations in either direction", () => {
    const alias = join(home, "alias");
    linkSync(first, alias);
    expect(() => reserveMacTarget(first, job({ protectedTargets: [alias] }))).toThrow(/target is protected/);
    expect(existsSync(root)).toBe(false);
    reserveMacTarget(second, job({ protectedTargets: [alias] }));
    expect(() => reserveMacTarget(first, job())).toThrow(/retained/);
    expect(() => reserveMacTarget(third, job({ protectedTargets: [second] }))).toThrow(/retained/);
    expect(readdirSync(root)).toHaveLength(1);
  });

  it.each([
    { terminateAt: 0 }, { terminateAt: Number.NaN }, { clearAt: Infinity }, { clearAt: 1 },
  ])("rejects invalid or expired deadlines before creating state (%j)", (fields) => {
    expect(() => reserveMacTarget(first, job(fields))).toThrow(/invalid or expired monotonic T\/D/);
    expect(existsSync(root)).toBe(false);
  });

  it.each([
    { candidate: "not-a-hash" }, { generation: " " }, { session: "" }, { operations: [] },
    { operations: ["version", "version"] },
  ])("rejects invalid reservation scope before creating state (%j)", (fields) => {
    expect(() => reserveMacTarget(first, job(fields))).toThrow(/invalid candidate/);
    expect(existsSync(root)).toBe(false);
  });

  it("rejects missing protected identities and refuses a symlink state root", () => {
    expect(() => reserveMacTarget(first, job({ protectedTargets: [join(home, "missing")] }))).toThrow();
    expect(existsSync(root)).toBe(false);
    const unrelated = join(home, "unrelated");
    mkdirSync(unrelated);
    symlinkSync(unrelated, root);
    expect(() => reserveMacTarget(first, job())).toThrow(/retained/);
    expect(readdirSync(unrelated)).toEqual([]);
  });

  it("never opens the user's lease directory on public-refusal or U4 connection failure", async () => {
    expect(() => refuseUncontainedMacHost("ae-bridge-real-host")).toThrow(RouteAdmissionError);
    await expect(connectOracleTarget()).rejects.toThrow(/oracle qualification refused/);
    expect(userInfo).not.toHaveBeenCalled();
    expect(existsSync(root)).toBe(false);
  });
});
