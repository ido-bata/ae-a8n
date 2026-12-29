import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TimeoutError } from "../../src/driver/core.js";
import { ORACLE_ADMIT_ENV } from "../../scripts/realhost-oracle/admission.mjs";
import { runProbe } from "../../scripts/realhost-oracle/probe.mjs";
import { runU4 } from "../../scripts/realhost-oracle/u4-comp.mjs";

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../../scripts/realhost-oracle/admission.mjs", async (original) => ({
  ...await original(),
  connectOracleTarget: connect,
}));
vi.mock("../../scripts/realhost-oracle/managed/protocol.mjs", async () => ({
  ...await import("../../src/protocol/envelope.js"),
  TimeoutError: (await import("../../src/driver/core.js")).TimeoutError,
}));

const INSTALL = resolve("/fixture");
const APP = join(INSTALL, "Adobe After Effects.app");
const REQUEST = "request-b";
let root, pkg, work, argv, poison;

function json(path, value) {
  writeFileSync(path, JSON.stringify(value));
}

beforeEach(() => {
  vi.stubEnv(ORACLE_ADMIT_ENV, APP);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "hrtime"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  connect.mockReset();
  root = mkdtempSync(join(tmpdir(), "u4-managed-"));
  pkg = join(root, "package");
  work = join(root, "work");
  poison = join(root, "candidate-executed");
  mkdirSync(join(pkg, "dist", "protocol"), { recursive: true });
  json(join(pkg, "package.json"), { version: "fixture", type: "module" });
  const source = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(poison)}, 'executed'); throw new Error('candidate executed');`;
  writeFileSync(join(pkg, "dist", "index.js"), source);
  writeFileSync(join(pkg, "dist", "protocol", "envelope.js"), source);
  const hostScript = join(root, "host.jsx");
  writeFileSync(hostScript, "host artifact fixture");
  argv = ["--package", pkg, "--install-dir", INSTALL, "--app-path", APP, "--work-dir", work,
    "--host-script", hostScript];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fakeManager(fault) {
  const log = [];
  const scopes = [];
  const items = { A: [], C: [] };
  let captures = 0;
  let count = 0;
  let bDeadline;
  let quarantineAt;
  const now = () => Number(process.hrtime.bigint()) / 1e6;
  const binding = (scope) => ({
    scope,
    generation: `generation-${scope.leg}`,
    leaseId: `lease-${scope.leg}`,
    reservationId: `reservation-${scope.leg}`,
    stopReservationId: `stop-${scope.leg}`,
  });
  const driverEpoch = (scope) => `driver-${scope.leg}`;
  const add = (scope, name) => items[scope.leg].push({ n: name, t: "Comp", k: "comp", w: 64, h: 64, d: 1, fps: 30 });
  const hung = () => new Promise(() => {});
  const target = {
    acquire(scope) {
      scopes.push(scope);
      log.push(`${scope.leg}:acquire`);
      if (fault === "hung acquire") return hung();
      const reservation = binding(scope);
      if (fault === "noncanonical ID") reservation.leaseId += " ";
      if (scope.leg === "C" && fault === "stale C generation") reservation.generation = "generation-A";
      if (scope.leg === "C" && fault === "stale C stop") reservation.stopReservationId = "stop-A";
      return reservation;
    },
    inherit(scope, reservation) {
      log.push(`${scope.leg}:inherit`);
      const { scope: expectedScope, ...ids } = binding(scope);
      expect(Object.isFrozen(reservation)).toBe(true);
      expect(reservation).toEqual(ids);
      const assigned = { scope: expectedScope, ...ids };
      if (fault === "failed handoff") throw new Error("inherit disconnected");
      if (fault === "hung inherit") return hung();
      if (fault === "changed generation at inherit") assigned.generation = "swapped";
      if (fault === "stale C" && scope.leg === "C") assigned.leaseId = "lease-A";
      return assigned;
    },
    readback(scope, lease, { deadline }) {
      const previous = log.filter((entry) => !entry.endsWith(":readback")).at(-1);
      log.push(`${scope.leg}:readback`);
      expect(lease).toEqual(binding(scope));
      const proof = {
        ...binding(scope), driverEpoch: driverEpoch(scope),
        independent: true, qualified: true, independentStopArmed: true,
        handoffConsumed: true, live: true,
      };
      if (previous === "A:u4.execProbe" && count === 2) {
        bDeadline = deadline;
        if (fault === "slow B readback") return new Promise((resolve) => setTimeout(() => resolve(proof), 3_100));
      }
      if (fault === "hung readback" || (fault === "expired before probe" && previous === "A:project.info")) return hung();
      if (fault === "late readback") {
        return new Promise((resolve) => setTimeout(() => {
          log.push("A:late readback");
          resolve(proof);
        }, 300_005));
      }
      if (fault === "unqualified" || (fault === "C unqualified" && scope.leg === "C")) proof.qualified = false;
      if (fault === "foreign candidate") proof.scope = { ...scope, candidate: "other" };
      if (fault === "foreign target") proof.scope = { ...scope, appPath: "/other.app" };
      if (fault === "foreign operations") proof.scope = { ...scope, operations: [...scope.operations, "arbitrary"] };
      if (fault === "foreign deadlines") proof.scope = { ...scope, clearAt: scope.clearAt + 1 };
      if (fault === "foreign stop") proof.stopReservationId = "other-stop";
      if (fault === "unarmed") proof.independentStopArmed = false;
      if (fault === "handoff not consumed") proof.handoffConsumed = false;
      if (fault === "changed before launch" ||
          (fault === "changed before probe" && previous === "A:project.info") ||
          (fault === "changed before B probe" && log.includes("A:completion"))) proof.generation = "swapped";
      if (fault === "lost B supervision" && previous === "A:pendingRequests") proof.live = false;
      return proof;
    },
    execute(call) {
      const { scope, operation, args } = call;
      expect(call).toMatchObject(binding(scope));
      expect(scope.operations).toContain(operation);
      expect(call.remainingMs).toBeGreaterThan(0);
      expect(call.deadline).toBeLessThanOrEqual(scope.terminateAt);
      expect(log.at(-1)).toBe(`${scope.leg}:readback`);
      log.push(`${scope.leg}:${operation}`);
      const reply = { ...binding(scope), operation, driverEpoch: driverEpoch(scope) };
      const success = (value) => ({ ...reply, value });
      if (operation === "launch") {
        expect(call.driverEpoch).toBeUndefined();
        if (fault === "lost launch") throw new Error("launch disconnected");
        for (const dir of ["inbox", "outbox", "staging"]) mkdirSync(join(scope.sessionRoot, dir), { recursive: true });
        json(join(scope.sessionRoot, "execution.json"), { epoch: fault === "foreign driver epoch" ? "other" : driverEpoch(scope) });
        return success({ ownership: "owned" });
      }
      expect(call.driverEpoch).toBe(driverEpoch(scope));
      if (operation === "project" || operation === "project.info") return success({ file: null });
      if (operation === "project.createComp") return success(add(scope, args.name));
      if (operation === "u4.execProbe") return success({ execCount: ++count });
      if (operation === "u4.slowComp") {
        const { params, timeoutMs } = args;
        expect(timeoutMs).toBe(3_000);
        expect(call.deadline).toBe(bDeadline);
        expect(call.remainingMs).toBeLessThanOrEqual(3_000);
        if (fault === "hung B call") return hung();
        const epoch = driverEpoch(scope);
        json(join(scope.sessionRoot, "inbox", `${REQUEST}.request.json`), {
          v: 1, id: REQUEST, method: operation, params, timeoutMs, session: { id: epoch, require: true },
        });
        writeFileSync(join(scope.sessionRoot, "staging", `${REQUEST}.entry.jsx`), "inert fixture");
        if (fault !== "B missing trace") json(join(scope.sessionRoot, "trace.jsonl"), { epoch, requestId: REQUEST });
        if (fault === "impostor timeout") {
          return { ...reply, requestId: REQUEST, error: Object.assign(new Error("not a driver error"), { name: "TimeoutError" }) };
        }
        const error = new TimeoutError(operation, timeoutMs, "unknown", timeoutMs - 100, undefined, "response", REQUEST);
        if (fault === "unwrapped timeout") throw error;
        if (fault === "mismatched timeout request") return { ...reply, error, requestId: "other" };
        if (!["B unresolved", "lost B supervision"].includes(fault)) {
          setTimeout(() => {
            log.push("A:completion");
            add(scope, params.name);
            const path = join(scope.sessionRoot, "outbox", `${REQUEST}.result.json`);
            json(path, { v: 1, id: fault === "B foreign result" ? "other" : REQUEST, ok: true, durationMs: 20_000,
              result: { name: params.name, execCount: 1 } });
            utimesSync(path, new Date(), new Date());
          }, timeoutMs + 100);
        }
        const publicError = fault === "wrapped public timeout" ? new Error("public timeout", { cause: error }) : error;
        return new Promise((resolve) => setTimeout(() =>
          resolve({ ...reply, requestId: REQUEST, error: publicError }), timeoutMs - 100));
      }
      if (operation === "pendingRequests") return success([{ id: REQUEST, method: "u4.slowComp", state: "timed-out" }]);
      if (operation === "version") return success(fault === "failed version" ? " " : "27.0");
      if (operation === "close") {
        if (fault === "lost quit") throw new Error("quit response lost");
        if (fault === "stale quit generation") reply.generation = "foreign";
        if (fault === "stale quit operation") reply.operation = "version";
        return success({ quit: fault !== "unverified quit", ownership: { kind: "owned" } });
      }
      throw new Error(`unexpected operation: ${operation}`);
    },
    observe(call) {
      const { scope, label, deadline, remainingMs } = call;
      expect(call).toMatchObject(binding(scope));
      expect(call.driverEpoch).toBe(driverEpoch(scope));
      expect(remainingMs).toBeGreaterThan(0);
      expect(remainingMs).toBeLessThanOrEqual(60_000);
      expect(deadline).toBeLessThanOrEqual(scope.terminateAt);
      expect(log.at(-1)).toBe(`${scope.leg}:readback`);
      log.push(`${scope.leg}:${label}`);
      if (fault === "lost probe" && label === "s2-after-slow-comp-b") return hung();
      const capturedAtMs = ++captures;
      const project = items[scope.leg];
      return { ...binding(scope), label, independent: true, driverEpoch: driverEpoch(scope),
        snapshot: { file: "", items: [...project], numItems: project.length, capturedAtMs, receivedAtMs: capturedAtMs } };
    },
    reconcile(call) {
      const { scope, remainingMs } = call;
      expect(call).toMatchObject(binding(scope));
      expect(call.driverEpoch).toBe(driverEpoch(scope));
      expect(remainingMs).toBeGreaterThan(0);
      log.push(`${scope.leg}:reconcile`);
      const proof = { ...binding(scope), driverEpoch: driverEpoch(scope), residual: "zero",
        protectedUnchanged: true, independent: true, leaseReleased: true };
      if (fault === "late closure") return new Promise((resolve) => setTimeout(() => resolve(proof), remainingMs + 5));
      if (fault === "present closure") proof.residual = "present";
      if (fault === "unknown closure") proof.residual = "unknown";
      if (fault === "foreign closure") proof.generation = "foreign";
      if (fault === "stale closure epoch") proof.driverEpoch = "foreign";
      if (fault === "protected changed") proof.protectedUnchanged = false;
      if (fault === "lease not released") proof.leaseReleased = false;
      return proof;
    },
    quarantine({ scope }) {
      quarantineAt = now();
      log.push(`${scope.leg}:quarantine`);
    },
  };
  return { target, log, scopes, bTiming: () => ({ bDeadline, quarantineAt }) };
}

async function scenario(fault) {
  const fixture = fakeManager(fault);
  connect.mockResolvedValue(fixture.target);
  const result = runU4(argv);
  await vi.advanceTimersByTimeAsync(700_000);
  const report = await result;
  expect(existsSync(poison)).toBe(false);
  expect(JSON.parse(readFileSync(join(work, "u4-report.json"), "utf8")).verdict).toBe(report.verdict);
  return { ...fixture, report, effects: fixture.log.filter((entry) => !entry.endsWith(":readback")) };
}

it("delegates the actual U4 entry in order, waits for matching B completion, and requalifies C", async () => {
  const { report, scopes, effects } = await scenario();
  expect(report.verdict, JSON.stringify(report.verdictFailures)).toBe("pass");
  expect(effects).toEqual([
    "A:acquire", "A:inherit", "A:launch", "A:project", "A:project.info", "A:s0-baseline",
    "A:project.createComp", "A:s1-after-comp-a", "A:u4.execProbe", "A:u4.execProbe", "A:u4.slowComp",
    "A:pendingRequests", "A:completion", "A:s2-after-slow-comp-b", "A:version", "A:close", "A:reconcile",
    "C:acquire", "C:inherit", "C:launch", "C:project", "C:s3-fresh-baseline",
    "C:project.createComp", "C:s4-after-comp-c", "C:close", "C:reconcile",
  ]);
  expect(scopes).toHaveLength(2);
  for (const scope of scopes) {
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.operations)).toBe(true);
    expect(scope).toMatchObject({ platform: "darwin", appPath: APP, installDir: INSTALL, candidate: report.artifacts.candidate });
    expect(scope.clearAt - scope.terminateAt).toBe(30_000);
  }
  expect(scopes[1].terminateAt).toBeGreaterThan(scopes[0].terminateAt);
  expect(report.legs["B.pending"].pending).toEqual([{ requestId: REQUEST, status: "timed-out" }]);
  expect(report.legs["B.oracle.exactlyOnce"]).toMatchObject({ sessionStillUsable: true, version: "27.0" });
  expect(report.legs["A.launch"].authority.generation).not.toBe(report.legs["C.launch"].authority.generation);
  expect(report.legs["A.launch"].authority.generation).not.toBe(report.legs["A.launch"].driverEpoch);
});

it.each([
  "unqualified", "failed handoff", "changed generation at inherit", "noncanonical ID",
  "hung inherit", "hung acquire", "hung readback",
  "foreign candidate", "foreign target", "foreign operations", "foreign deadlines",
  "foreign stop", "unarmed", "handoff not consumed", "changed before launch",
])("issues zero host operations for %s", async (fault) => {
  const { report, effects } = await scenario(fault);
  expect(report.verdict).toBe("fail");
  expect(effects).toEqual(["hung acquire", "noncanonical ID"].includes(fault) ?
    ["A:acquire", "A:quarantine"] : ["A:acquire", "A:inherit", "A:quarantine"]);
});

it.each([
  ["lost launch", ["A:launch"]],
  ["changed before probe", ["A:launch", "A:project", "A:project.info"]],
  ["expired before probe", ["A:launch", "A:project", "A:project.info"]],
  ["foreign driver epoch", ["A:s1-after-comp-a", "A:u4.execProbe"]],
  ["impostor timeout", ["A:u4.slowComp"]],
  ["unwrapped timeout", ["A:u4.slowComp"]],
  ["mismatched timeout request", ["A:u4.slowComp"]],
  ["lost B supervision", ["A:pendingRequests"]],
  ["B unresolved", ["A:pendingRequests"]],
  ["B foreign result", ["A:completion"]],
  ["B missing trace", ["A:s2-after-slow-comp-b"]],
  ["changed before B probe", ["A:completion"]],
  ["lost probe", ["A:s2-after-slow-comp-b"]],
  ["failed version", ["A:version"]],
])("quarantines %s without speculative quit, retries, or C", async (fault, expected) => {
  const { report, effects } = await scenario(fault);
  expect(report).toMatchObject({ verdict: "fail", cleanupPending: true });
  expect(effects).toEqual(expect.arrayContaining(expected));
  expect(effects).not.toContain("A:close");
  expect(effects.some((entry) => entry.startsWith("C:"))).toBe(false);
  expect(effects.at(-1)).toBe("A:quarantine");
  expect(effects.filter((entry) => entry === "A:quarantine")).toHaveLength(1);
  expect(effects.filter((entry) => entry === "A:u4.slowComp").length).toBeLessThanOrEqual(1);
  if (["changed before probe", "expired before probe"].includes(fault)) expect(effects).not.toContain("A:s0-baseline");
  expect(effects.filter((entry) => entry === "A:s2-after-slow-comp-b")).toHaveLength(
    ["lost probe", "B missing trace", "failed version"].includes(fault) ? 1 : 0,
  );
  if (["impostor timeout", "unwrapped timeout", "mismatched timeout request"].includes(fault)) {
    expect(effects).not.toContain("A:pendingRequests");
  }
});

it("never dispatches when a matching readback arrives after its deadline", async () => {
  const { report, log } = await scenario("late readback");
  expect(report.verdict).toBe("fail");
  expect(log).toEqual(["A:acquire", "A:inherit", "A:readback", "A:quarantine", "A:late readback"]);
});

it.each(["unverified quit", "lost quit", "stale quit generation", "stale quit operation",
  "unknown closure", "present closure", "foreign closure", "stale closure epoch",
  "late closure", "protected changed", "lease not released", "stale C", "stale C generation", "stale C stop", "C unqualified",
])("never launches C when %s", async (fault) => {
  const { report, effects } = await scenario(fault);
  expect(report.verdict).toBe("fail");
  expect(effects.filter((entry) => entry.endsWith(":close"))).toEqual(["A:close"]);
  expect(effects).not.toContain("C:launch");
  expect(effects.at(-1)).toBe(fault.startsWith("stale C") || fault === "C unqualified" ? "C:quarantine" : "A:quarantine");
  if (["stale C generation", "stale C stop"].includes(fault)) expect(effects).not.toContain("C:inherit");
  if (fault.startsWith("stale quit")) expect(effects).not.toContain("A:reconcile");
});

it.each([["slow B readback", 0], ["hung B call", 1]])(
  "enforces the 3,000 ms budget for %s, including the pre-dispatch check",
  async (fault, sends) => {
    const { report, effects, bTiming } = await scenario(fault);
    expect(report).toMatchObject({ verdict: "fail", cleanupPending: true });
    expect(report.legs["B.timeout.return"].returnedMs).toBe(3_000);
    expect(bTiming().quarantineAt).toBe(bTiming().bDeadline);
    expect(effects.filter((entry) => entry === "A:u4.slowComp")).toHaveLength(sends);
    expect(effects.slice(effects.indexOf("A:u4.execProbe") + 2)).toEqual([
      ...(sends ? ["A:u4.slowComp"] : []), "A:quarantine",
    ]);
  },
);

it("normalizes the selected app path before binding", async () => {
  argv[5] = [INSTALL, "subdir", "..", basename(APP)].join(sep);
  const { scopes, report } = await scenario();
  expect(report.verdict).toBe("pass");
  expect(scopes[0].appPath).toBe(APP);
});

it("joins a typed timeout preserved as the public error's cause", async () => {
  const { report } = await scenario("wrapped public timeout");
  expect(report.verdict).toBe("pass");
  expect(report.legs["B.timeout.return"].causeName).toBe("TimeoutError");
});

it("refuses a missing manager before inspecting the package", async () => {
  connect.mockResolvedValue(undefined);
  rmSync(pkg, { recursive: true });
  await expect(runU4(argv)).rejects.toThrow("target manager not connected");
  expect(existsSync(join(work, "session-a"))).toBe(false);
});

it("standalone probe never consults even a connected manager", async () => {
  connect.mockResolvedValue(fakeManager().target);
  await expect(runProbe({ appPath: APP, workDir: work })).rejects.toThrow("no live managed U4 generation");
  expect(connect).not.toHaveBeenCalled();
  expect(existsSync(work)).toBe(false);
});
