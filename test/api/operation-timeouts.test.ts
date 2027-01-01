/**
 * A budget per operation, and getting the open project back after a timeout (#22).
 *
 * On a real AE (26.5x89) `project.open` took 330–510 ms inside AE, so with a
 * 400 ms session budget the open timed out although it finished, and the
 * caller had no `Project` except by opening the file again. The timed-out
 * script keeps running; that must stay true, and nothing here may run an
 * operation twice or edit anything the caller did not ask for.
 */

import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type * as FilePromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TimeoutError } from "../../src/driver/core.js";
import { ExecutionRequestStore, executionStatePath } from "../../src/driver/request-store.js";
import { assertDispatchBudget } from "../../src/driver/transport.js";
import type { HostOwnership, HostTransport, InvokeOptions } from "../../src/driver/transport.js";
import { RecordingController } from "../../src/evidence/recording.js";
import { AfterEffects, AfterEffectsError } from "../../src/index.js";
import { FakeAfterEffectsTransport } from "../../src/testing/index.js";

const logWrite = vi.hoisted(() => vi.fn<() => Promise<void> | undefined>());
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof FilePromises>();
  return {
    ...fs,
    appendFile: (...args: Parameters<typeof fs.appendFile>) => logWrite() ?? fs.appendFile(...args),
  };
});

/**
 * Behaves like `DoScriptFile` on a real AE: a script runs to completion even
 * after the caller stops waiting for it, and a later script starts only once
 * the earlier one has finished.
 */
class SlowScriptsTransport implements HostTransport {
  readonly kind = "slow-scripts";
  readonly inner = new FakeAfterEffectsTransport();
  /** Methods whose scripts take this long inside "AE". */
  readonly delays = new Map<string, number>();
  /** Methods in the order their scripts actually ran. */
  readonly ran: string[] = [];
  #tail: Promise<void> = Promise.resolve();

  available(): Promise<boolean> {
    return this.inner.available();
  }
  ownership(): HostOwnership {
    return this.inner.ownership();
  }
  launch(): Promise<void> {
    return this.inner.launch();
  }
  close(): Promise<void> {
    return this.inner.close();
  }

  invoke(entry: string, options: InvokeOptions = {}): Promise<void> {
    const method = methodOf(entry);
    const run = this.#tail.then(async () => {
      await sleep(this.delays.get(method) ?? 0);
      await this.inner.invoke(entry);
      this.ran.push(method);
    });
    this.#tail = run.catch(() => undefined);
    return new Promise<void>((resolve, reject) => {
      run.then(resolve, reject);
      // Aborting ends the caller's wait only; `run` carries on.
      options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }

  /** Resolves once every script handed over so far has finished. */
  settled(): Promise<void> {
    return this.#tail;
  }
}

/**
 * The request the entry script belongs to.
 *
 * The entry script's name is unique per call, so the id is read from the
 * script itself: it carries the path of its request.
 */
function requestIdOf(entry: string): string | null {
  const source = readFileSync(entry, "utf-8");
  const match = /inbox[/\\]([^"\\/]+)\.request\.json/.exec(source);
  return match?.[1] ?? null;
}

function methodOf(entry: string): string {
  const id = requestIdOf(entry);
  if (id === null) {
    return "?";
  }
  const request = join(entry, "..", "..", "inbox", `${id}.request.json`);
  return existsSync(request) ? (JSON.parse(readFileSync(request, "utf-8")) as { method: string }).method : "?";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let root: string;
let transport: SlowScriptsTransport;
let path: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "a8n-optimeout-"));
  transport = new SlowScriptsTransport();
  path = join(root, "fixture.aep");
  writeFileSync(path, "fake");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

describe("public session close", () => {
  it("times out a stalled transport local close, never re-sends quit and fences re-entry", async () => {
    const ae = await launch();
    const fallback = deferred();
    const close = vi.spyOn(transport, "close").mockReturnValue(fallback.promise);
    const started = performance.now();
    const safety = setTimeout(fallback.resolve, 750);
    try {
      const first = ae.close({ timeoutMs: 150 });
      const second = ae.close({ timeoutMs: 150 });
      const [a, b] = await Promise.allSettled([first, second]);
      const failure = {
        status: "rejected",
        reason: {
          name: "AfterEffectsError", op: "session.close",
          cause: expect.any(TimeoutError),
          recovery: { delivery: "unknown", state: "unrecovered", reentry: "blocked" },
        },
      };
      expect(a).toMatchObject(failure);
      expect(b).toMatchObject(failure);
      expect(performance.now() - started).toBeLessThan(500);
      await expect(ae.close()).resolves.toMatchObject({ quit: false, reason: "already closed" });
      await expect(ae.version()).rejects.toThrow(/closed/);
      expect(sent("app.quit")).toBe(1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      clearTimeout(safety);
      fallback.resolve();
    }
  });

  it("does not start quit or transport close after stalled recording finalization", async () => {
    const ae = await launch();
    void ae.record;
    const finalize = deferred();
    vi.spyOn(RecordingController.prototype, "finalizeAll").mockReturnValue(finalize.promise);
    const close = vi.spyOn(transport, "close");
    const safety = setTimeout(finalize.resolve, 750);
    try {
      await expect(ae.close({ timeoutMs: 80 })).rejects.toMatchObject({
        cause: expect.any(TimeoutError),
        recovery: { delivery: "not-sent", state: "unrecovered", reentry: "blocked" },
      });
      finalize.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent("app.quit")).toBe(0);
      expect(close).not.toHaveBeenCalled();
    } finally {
      clearTimeout(safety);
      finalize.resolve();
    }
  });

  it("bounds a second close waiter without cancelling the first close or sending another quit", async () => {
    const ae = await launch();
    const closing = deferred();
    const entered = deferred();
    const close = vi.spyOn(transport, "close").mockImplementation(() => {
      entered.resolve();
      return closing.promise;
    });
    const first = ae.close();
    await entered.promise;
    const safety = setTimeout(closing.resolve, 750);
    try {
      await expect(ae.close({ timeoutMs: 100 })).rejects.toMatchObject({
        cause: expect.any(TimeoutError),
        recovery: { delivery: "unknown", state: "unrecovered", reentry: "blocked" },
      });
      expect(close).toHaveBeenCalledExactlyOnceWith();
      expect(sent("app.quit")).toBe(1);
    } finally {
      clearTimeout(safety);
      closing.resolve();
      await expect(first).resolves.toMatchObject({ quit: true });
    }
  });

  it("detaches a custom attached connection without sending quit", async () => {
    transport.inner.ownershipKind = "attached";
    const disconnect = vi.fn(() => Promise.resolve());
    const ae = await AfterEffects.attach({
      sessionRoot: join(root, "session"), transport: Object.assign(transport, { disconnect }),
    });
    await expect(ae.close({ timeoutMs: 150 })).resolves.toMatchObject({ quit: false });
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(sent("app.quit")).toBe(0);
  });

  it("clears all invocation poll timers and treats a script exception as settled, not an automatic quit", async () => {
    const schedule = vi.spyOn(globalThis, "setTimeout");
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    const fake = new FakeAfterEffectsTransport();
    const quit = vi.spyOn(fake.app, "quit");
    const sessionRoot = join(root, "session");
    const ae = await AfterEffects.launch({ sessionRoot, transport: fake });
    vi.spyOn(fake, "invoke").mockImplementationOnce((entry) => {
      const id = requestIdOf(entry)!;
      writeFileSync(join(sessionRoot, "outbox", `${id}.result.json`), JSON.stringify({
        v: 1, id, ok: false, durationMs: 0,
        error: { name: "Error", message: "script rejected", line: 17 },
      }));
      return Promise.resolve();
    });
    await expect(ae.version()).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "script rejected", line: 17 }),
    });
    expect(quit).not.toHaveBeenCalled();
    await expect(ae.version()).resolves.toEqual(expect.any(String));
    await expect(ae.close()).resolves.toMatchObject({ quit: true });
    const polls = schedule.mock.calls.flatMap((args, i) =>
      args[1] === 1_000 ? [schedule.mock.results[i]!.value as ReturnType<typeof setTimeout>] : []);
    expect(polls.length).toBeGreaterThan(0);
    expect(polls.filter((poll) => !cancel.mock.calls.some(([handle]) => handle === poll))).toHaveLength(0);
  });
});

function launch(timeoutMs = 5_000, quitTimeoutMs?: number): Promise<AfterEffects> {
  return AfterEffects.launch({
    sessionRoot: join(root, "session"),
    transport,
    timeoutMs,
    ...(quitTimeoutMs === undefined ? {} : { quitTimeoutMs }),
  });
}

/** Request envelopes the driver sent for a method. */
function sent(method: string): number {
  const inbox = join(root, "session", "inbox");
  return readdirSync(inbox).filter((name) => {
    const request = JSON.parse(readFileSync(join(inbox, name), "utf-8")) as { method: string };
    return request.method === method;
  }).length;
}

async function timesOut(promise: Promise<unknown>): Promise<AfterEffectsError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AfterEffectsError);
  expect((error as AfterEffectsError).cause).toBeInstanceOf(TimeoutError);
  return error as AfterEffectsError;
}

describe("public lifecycle deadlines", () => {
  it.each([false, true])("does not renew a queued invocation's budget (expired before send: %s)", async expired => {
    // The expired-before-send case leaves a timed-out record whose script
    // never reached the host, so no late result can ever land: the quit
    // inside close() waits the timed-out gate's budget and is refused
    // unsent (#693). A small quit budget keeps that wait inside the test
    // budget; the refusal itself is the honest outcome.
    const ae = await launch(5_000, 400);
    const invoke = transport.invoke.bind(transport);
    const start = process.hrtime.bigint();
    const elapsed = () => Number(process.hrtime.bigint() - start) / 1e6;
    const sentAt: number[] = [];
    let abortedAt: number | undefined;
    let finished!: () => void;
    const late = new Promise<void>(resolve => { finished = resolve; });
    transport.invoke = async (entry, options = {}) => {
      options.signal?.addEventListener("abort", () => { abortedAt = elapsed(); }, { once: true });
      try {
        await sleep(expired ? 700 : 250);
        assertDispatchBudget(options);
        sentAt.push(elapsed());
        await invoke(entry);
        await sleep(550);
      } finally {
        finished();
      }
    };
    logWrite.mockReset().mockImplementation(() => Promise.reject(new Error("record unavailable")));
    try {
      const failure = await timesOut(ae.showModalDialog("queued", { timeoutMs: 500 }));
      const returned = elapsed();
      await late;
      console.info({ expired, sentAt, abortedAt, returned, settled: elapsed() });
      expect(sentAt).toHaveLength(expired ? 0 : 1);
      expect(transport.ran.filter(method => method === "ui.alert")).toHaveLength(expired ? 0 : 1);
      expect(returned).toBeGreaterThanOrEqual(490);
      expect(returned).toBeLessThanOrEqual(500);
      expect(failure.cause).toMatchObject({ delivery: "unknown", closure: "unverified" });
      expect(logWrite).toHaveBeenCalled();
    } finally {
      logWrite.mockReset();
      transport.invoke = invoke;
      await ae.close().catch(() => undefined);
    }
  });

  it.each(["stalled", "failed"])("preserves delivery across epoch loss with %s trace writes", async fault => {
    const ae = await launch();
    const invoke = transport.invoke.bind(transport);
    const session = join(root, "session");
    const snapshot = mkdtempSync(join(root, "at-send-"));
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    logWrite.mockReset().mockImplementation(() =>
      fault === "stalled" ? stalled : Promise.reject(new Error("disk unavailable")));
    try {
      await ae.version();
      expect(logWrite).toHaveBeenCalled();
      let attempts = 0;
      transport.invoke = (entry, options) => {
        attempts++;
        // Recover only the durable bytes available when the transport took
        // ownership. Neither a late response nor trace flush may be needed.
        copyFileSync(executionStatePath(session), executionStatePath(snapshot));
        return invoke(entry, options).then(() => new Promise<void>(() => {}));
      };
      const error = await timesOut(ae.showModalDialog("lost", { timeoutMs: 600 }));
      expect(error.cause).toMatchObject({ delivery: "unknown", closure: "unverified" });
      const { requestId } = error.cause as TimeoutError;
      expect(requestId).toBeTruthy();
      for (const dir of [snapshot, session]) {
        const recovered = new ExecutionRequestStore(dir, { epoch: "replacement" });
        expect(recovered.unresolvedRequests()).toContainEqual(expect.objectContaining({
          id: requestId, method: "ui.alert", state: "unknown",
        }));
      }
      expect(attempts).toBe(1);
      expect(sent("ui.alert")).toBe(1);
      if (fault === "stalled") expect(logWrite).toHaveBeenCalledTimes(1);
    } finally {
      release();
      logWrite.mockReset();
      transport.invoke = invoke;
      await ae.close();
    }
  });

  it("does not wait for stalled evidence writes before returning a timeout", async () => {
    // The hung invoke never produces a result file, so the timed-out
    // record stays unproven and the quit inside close() waits the gate's
    // budget before being refused unsent (#693); keep that wait small.
    const ae = await launch(5_000, 400);
    const invoke = transport.invoke.bind(transport);
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    logWrite.mockClear().mockImplementation(() => stalled);
    try {
      await ae.version();
      expect(logWrite).toHaveBeenCalled();
      transport.invoke = () => new Promise<void>(() => {});
      const start = performance.now();
      await timesOut(ae.project({ timeoutMs: 500 }));
      expect(performance.now() - start).toBeLessThan(2_500);
    } finally {
      release();
      logWrite.mockReset();
      transport.invoke = invoke;
      await ae.close().catch(() => undefined);
    }
  });

  it("expires a silent launch without starting a census or sending a late probe", async () => {
    let release!: () => void;
    transport.launch = () => new Promise<void>(resolve => { release = resolve; });
    const diagnostics = vi.fn(() => "unknown");
    Object.assign(transport, { hostState: diagnostics, pendingLaunch: diagnostics });
    const start = performance.now();
    const failure = await timesOut(AfterEffects.launch({
      sessionRoot: join(root, "session"), transport, readinessTimeoutMs: 500,
    }));
    const elapsed = performance.now() - start;
    release();
    await sleep(20);
    expect(failure.cause).toMatchObject({ phase: "process-spawn", timeoutMs: 500, closure: "unverified" });
    expect(elapsed).toBeLessThan(2_000);
    expect(diagnostics).not.toHaveBeenCalled();
    expect(transport.ran).toEqual([]);
  });
});

describe("ae.project()", () => {
  it("bounds an 8s public call even when host diagnostics would block for 30s (#324)", async () => {
    const ae = await launch();
    let diagnostics = 0;
    Object.assign(transport, {
      hostState() {
        diagnostics++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        return "unknown";
      },
    });
    // Drop the response after the fake host has run the original script.
    const invoke = transport.invoke.bind(transport);
    transport.invoke = async (entry, options) => {
      await invoke(entry, options);
      return new Promise<void>(() => {});
    };
    const start = process.hrtime.bigint();
    const error = await timesOut(ae.showModalDialog("deadline", { timeoutMs: 8_000 }));
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    console.info({ elapsed, diagnostics, attempts: sent("ui.alert") });
    expect(elapsed).toBeGreaterThanOrEqual(7_990);
    expect(elapsed).toBeLessThanOrEqual(8_500);
    expect(diagnostics).toBe(0);
    expect(error.cause).toMatchObject({
      timeoutMs: 8_000, phase: "invoke", delivery: "unknown", closure: "unverified",
    });
    expect(transport.ran.filter((method) => method === "ui.alert")).toHaveLength(1);
    transport.invoke = invoke;
    await ae.close();
  }, 45_000);

  it("returns the project a timed-out openProject went on to open, without opening it again", async () => {
    const ae = await launch();
    // The budget must clear pre-dispatch scheduling jitter — a loaded
    // runner can stall the request/bootstrap writes past a few hundred ms,
    // which would refuse the send (ScriptNotSentError) instead of timing
    // out a delivered script (#680) — while staying well under the host's
    // 2s delay so the timeout still fires first.
    transport.delays.set("project.open", 2_000);

    await timesOut(ae.openProject(path, { timeoutMs: 500 }));

    const project = await ae.project();
    expect((await project.info()).file).toBe(path);
    expect(transport.inner.app.openedPaths).toEqual([path]);
    expect(sent("project.open")).toBe(1);
    expect(transport.ran.filter((m) => m === "project.open")).toHaveLength(1);

    // The handle works, and nothing was edited on the way.
    expect(transport.inner.app.project.dirty).toBe(false);
    expect((await project.comps()).map((c) => c.name)).toEqual(["Main"]);
    await ae.close();
  });

  it("changes nothing: no open, no close, unsaved changes stay unsaved", async () => {
    const ae = await launch();
    const opened = await ae.openProject(path);
    const layer = await (await opened.comp("Main")).layer("Solid 1");
    await (await layer.effects.apply("ADBE Fake Gaussian Blur")).parameter("Amount").set(30);
    expect(transport.inner.app.project.dirty).toBe(true);

    const again = await ae.project();
    expect(transport.inner.app.openedPaths).toEqual([path]);
    expect(transport.inner.app.project.dirty).toBe(true);
    const effects = await (await (await again.comp("Main")).layer("Solid 1")).effects.all();
    expect(effects.map((e) => e.matchName)).toEqual(["ADBE Fake Gaussian Blur"]);
    await ae.close({ unsavedChanges: "discard" });
  });
});

describe("a budget per operation", () => {
  it("applies to that call only; the session budget still holds for the next", async () => {
    const ae = await launch(5_000);
    // The budget must clear pre-dispatch jitter (Windows CI has exceeded
    // 50 ms) yet stay below the host delay so the call still times out.
    transport.delays.set("project.open", 2_000);
    transport.delays.set("project.info", 200);

    const error = await timesOut(ae.openProject(path, { timeoutMs: 800 }));
    expect(error.message).toContain("800ms");
    // The host delay plus queueing is over the 800 ms above but well
    // inside the 5 s session budget.
    await expect(ae.project()).resolves.toBeDefined();

    const trace = ae.traceEvents.filter((e) => e.op === "project.open" || e.op === "project.info");
    expect(trace.map((e) => `${e.op}:${e.status}`)).toEqual(["project.open:timeout", "project.info:ok"]);
    await ae.close();
  });

  it("can be longer than the session budget", async () => {
    const ae = await launch(100);
    transport.delays.set("project.open", 300);
    await expect(ae.openProject(path, { timeoutMs: 3_000 })).resolves.toBeDefined();
    expect(sent("project.open")).toBe(1);
    await ae.close();
  });

  it("lets a timed-out render finish once, and does not render again by itself", async () => {
    const ae = await launch();
    const project = await ae.openProject(path);
    const comp = await project.comp("Main");
    transport.delays.set("comp.renderFrame", 1_500);

    await timesOut(comp.renderFrame(2, { timeoutMs: 600 }));
    await transport.settled();

    const renders = transport.inner.app.project.item(1)?.renders ?? [];
    expect(renders.map((r) => r.frame)).toEqual([2]);
    expect(existsSync(renders[0]!.path)).toBe(true);
    expect(sent("comp.renderFrame")).toBe(1);
    await ae.close({ unsavedChanges: "discard" });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects timeoutMs %s before sending anything", async (bad) => {
    const ae = await launch();
    await expect(ae.openProject(path, { timeoutMs: bad })).rejects.toBeInstanceOf(TypeError);
    await expect(ae.project({ timeoutMs: bad })).rejects.toBeInstanceOf(TypeError);
    expect(sent("project.open")).toBe(0);
    expect(sent("project.info")).toBe(0);
    await ae.close();
  });
});
