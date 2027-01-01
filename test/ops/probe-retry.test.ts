/**
 * Readiness probe retry (#631): a cold-starting host can refuse the first
 * DoScriptFile with -600/-609 while its Apple Event interface is still
 * coming up. The probe is retried inside the readiness budget while the
 * host is alive, never retried for real refusals, and stopped as soon as
 * the host is proven gone. Driven through the real `AeDriver.start()` path
 * against the in-repo fake transport; only the delivery failure is faked.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AeDriver } from "../../src/driver/core.js";
import { ScriptInvocationError } from "../../src/driver/script-invocation.js";
import { FakeAfterEffectsTransport } from "../../src/testing/fake-transport.js";
import { TraceRecorder, type TraceEvent } from "../../src/trace.js";

let sessionRoot: string;
let traceFile: string;
let events: TraceEvent[];

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-probe-retry-"));
  traceFile = join(sessionRoot, "trace.jsonl");
  events = [];
});

afterEach(() => {
  rmSync(sessionRoot, { recursive: true, force: true });
});

function deliveryError(code: number): ScriptInvocationError {
  return new ScriptInvocationError(
    "osascript",
    1,
    `79:121: execution error: Adobe After Effects 2027でエラーが起きました: 接続が無効です。 (${code})`,
  );
}

/**
 * A fake host whose first `failures` deliveries reject with the scripted
 * osascript error; later deliveries run the fake host as usual.
 */
class FlakyDeliveryTransport extends FakeAfterEffectsTransport {
  attempts = 0;
  failures: number;
  failureFactory: () => Error;

  constructor(failures: number, failureFactory: () => Error) {
    super();
    this.failures = failures;
    this.failureFactory = failureFactory;
  }

  override invoke(entryScriptPath: string): Promise<void> {
    this.attempts += 1;
    if (this.attempts <= this.failures) {
      return Promise.reject(this.failureFactory());
    }
    return super.invoke(entryScriptPath);
  }
}

function makeDriver(
  transport: FakeAfterEffectsTransport,
  options: { readinessTimeoutMs?: number; probeRetryPollMs?: number } = {},
): AeDriver {
  const trace = new TraceRecorder({ file: traceFile });
  trace.subscribe((event) => events.push(event));
  return new AeDriver({
    transport,
    sessionRoot,
    trace,
    readinessTimeoutMs: options.readinessTimeoutMs ?? 5_000,
    probeRetryPollMs: options.probeRetryPollMs ?? 5,
  });
}

function launchEvent(): TraceEvent | undefined {
  return events.find((event) => event.op === "session.launch");
}

function stepTimings(
  event: TraceEvent,
): readonly { stepId: string; actual?: Record<string, unknown> }[] {
  const timings = (
    event as unknown as { stepTimings?: { stepId: string; actual?: Record<string, unknown> }[] }
  ).stepTimings;
  return timings ?? [];
}

describe("readiness probe retry (#631)", () => {
  it("retries transient -609 delivery failures and starts once the host answers", async () => {
    const transport = new FlakyDeliveryTransport(2, () => deliveryError(-609));
    const driver = makeDriver(transport);

    const info = await driver.start();

    expect(info.version).toBeDefined();
    expect(transport.attempts).toBe(3);
    const launch = launchEvent();
    expect(launch?.status).toBe("ok");
    const steps = stepTimings(launch!);
    expect(steps.filter((step) => step.stepId === "extendscript-response").length).toBe(3);
    const retries = steps.filter((step) => step.stepId === "extendscript-response-retry");
    expect(retries.length).toBe(2);
    expect(retries[0]!.actual).toMatchObject({ attempt: 1, hostState: "alive" });
  });

  it("retries transient -600 delivery failures the same way", async () => {
    const transport = new FlakyDeliveryTransport(1, () => deliveryError(-600));
    const driver = makeDriver(transport);

    await driver.start();

    expect(transport.attempts).toBe(2);
  });

  it("never retries a real refusal (-1743)", async () => {
    const transport = new FlakyDeliveryTransport(10, () => deliveryError(-1743));
    const driver = makeDriver(transport);

    await driver.start().catch(() => {});

    expect(transport.attempts).toBe(1);
    const steps = stepTimings(launchEvent()!);
    expect(steps.filter((step) => step.stepId === "extendscript-response-retry").length).toBe(0);
  });

  it("stops retrying as soon as the host is proven gone", async () => {
    const transport = new FlakyDeliveryTransport(10, () => deliveryError(-609));
    transport.hostStateKind = "gone";
    const driver = makeDriver(transport, { readinessTimeoutMs: 5_000 });

    await driver.start().catch(() => {});

    expect(transport.attempts).toBe(1);
  });

  it("gives up once the readiness budget is spent, with retry evidence preserved", async () => {
    const transport = new FlakyDeliveryTransport(1_000, () => deliveryError(-609));
    // Each retry cycle costs a poll sleep plus a delivery round-trip; on
    // Windows the timer granularity alone is ~15.6ms, so a 120ms budget
    // can fit fewer than the three attempts this test asserts (#680).
    // 500ms leaves the asserted count deterministic on a loaded runner
    // while still expiring inside the test.
    const driver = makeDriver(transport, { readinessTimeoutMs: 500, probeRetryPollMs: 10 });

    const error = (await driver.start().catch((thrown: unknown) => thrown)) as Error;

    expect(error).toBeInstanceOf(Error);
    expect(transport.attempts).toBeGreaterThan(2);
    const launch = launchEvent();
    expect(launch?.status).toBe("error");
    const retries = stepTimings(launch!).filter(
      (step) => step.stepId === "extendscript-response-retry",
    );
    expect(retries.length).toBeGreaterThan(1);
    expect(retries[0]!.actual).toMatchObject({ hostState: "alive" });
  });

  it("does not retry errors that are not script delivery failures", async () => {
    const transport = new FlakyDeliveryTransport(10, () => new Error("connection is invalid (-609)"));
    const driver = makeDriver(transport);

    await driver.start().catch(() => {});

    // A plain Error carrying the same text is not proof of the transient
    // delivery class — only ScriptInvocationError is — so nothing retries.
    expect(transport.attempts).toBe(1);
  });
});

/**
 * Host-gone abort during the probe wait (#648): run9 showed a spawned pid
 * vanish mid-timeout while a foreign pid appeared — the probe could not
 * tie the timeout to a dead host and burned the whole readiness budget.
 * `abortOnHostGone` ends the wait on the first proven "gone" instead.
 */
describe("readiness probe host-gone abort (#648)", () => {
  /**
   * A fake host whose invoke never answers on its own — it only settles
   * when the call's abort signal fires, like a real transport waiting on
   * a host that stopped existing.
   */
  class HangingInvokeTransport extends FakeAfterEffectsTransport {
    override invoke(
      _entryScriptPath: string,
      options?: { signal?: AbortSignal },
    ): Promise<void> {
      return new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () =>
          reject(new Error("invocation abandoned: the call's deadline passed")),
        );
      });
    }
  }

  it("ends the probe wait as soon as the host is proven gone, not at the deadline", async () => {
    const transport = new HangingInvokeTransport();
    transport.hostStateKind = "gone";
    const driver = makeDriver(transport, { readinessTimeoutMs: 30_000 });

    const began = Date.now();
    const error = (await driver.start().catch((thrown: unknown) => thrown)) as Error;

    // ~1 s supervision poll, nowhere near the 30 s budget.
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).not.toBe("TimeoutError");
    const launch = launchEvent();
    expect(launch?.status).toBe("error");
  });

  it("keeps waiting — and times out honestly — while the host state is only unknown", async () => {
    const transport = new HangingInvokeTransport();
    transport.hostStateKind = "unknown";
    const driver = makeDriver(transport, { readinessTimeoutMs: 300 });

    const began = Date.now();
    const error = (await driver.start().catch((thrown: unknown) => thrown)) as Error;

    // "unknown" is not a death certificate: the deadline still decides.
    expect(error.name).toBe("TimeoutError");
    expect(Date.now() - began).toBeLessThan(10_000);
  });
});
