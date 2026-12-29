/**
 * UNKNOWN-hold gate (#510, spec §UNKNOWNの影響範囲と継続条件): a mutation
 * whose effect scope an earlier request's UNKNOWN outcome covers is
 * refused before dispatch — nothing is sent — until the consumer
 * reconciles or acknowledges the UNKNOWN, or the session rebuilds into
 * a new epoch. Reads always continue; `app.quit` is exempt so a held
 * session can still be left.
 *
 * The fake host is real enough for the released path: after
 * `acknowledgeUnknown` the same call dispatches and answers.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AeDriver, UnknownScopeHoldError } from "../../../src/driver/core.js";
import { ExecutionRequestStore } from "../../../src/driver/request-store.js";
import { TraceRecorder } from "../../../src/trace.js";
import { FakeAfterEffectsTransport } from "../../../src/testing/fake-transport.js";

let sessionRoot: string;
let transport: FakeAfterEffectsTransport;

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-unknown-hold-"));
  transport = new FakeAfterEffectsTransport();
});

afterEach(() => {
  rmSync(sessionRoot, { recursive: true, force: true });
});

function makeDriver(): AeDriver {
  return new AeDriver({
    transport,
    sessionRoot,
    trace: new TraceRecorder({ file: join(sessionRoot, "trace.jsonl") }),
  });
}

/**
 * Leave an `unknown` record in the execution store the way an epoch
 * handoff does: dispatched under an older generation, outcome unproven.
 * The driver's own epoch differs, so the record carries over as
 * `unknown` — exactly the state the gate reads.
 */
function seedUnknown(
  id: string,
  method: string,
  effectScope: string,
  state: "unknown" | "timed-out" | "settled" = "unknown",
): void {
  const store = new ExecutionRequestStore(sessionRoot, { epoch: "seed-epoch" });
  store.recordRequestSent({
    id,
    method,
    transport: "script-invocation",
    effectClass: "unknown-side-effect",
    effectScope,
    since: new Date().toISOString(),
  });
  store.recordRequestSettled(id, {
    state,
    outcome: state === "settled" ? "ok" : "timeout",
  });
}

const APPLY_EFFECT = {
  comp: "Main",
  layer: "Solid 1",
  effect: "ADBE Fake Gaussian Blur",
};

describe("UNKNOWN-hold gate (#510)", () => {
  it("holds a covered mutation until the UNKNOWN is acknowledged", async () => {
    seedUnknown("u1", "layer.applyEffect", "target");
    const driver = makeDriver();
    await driver.start();

    await expect(driver.call("layer.applyEffect", APPLY_EFFECT)).rejects.toBeInstanceOf(
      UnknownScopeHoldError,
    );

    // Reads continue while the hold stands.
    await expect(driver.call("app.info")).resolves.toBeDefined();

    // The consumer's authorized disposition releases exactly that scope's hold.
    expect(driver.acknowledgeUnknown("u1", "discarded")).toBe(true);
    const applied = await driver.call<{ created: boolean }>(
      "layer.applyEffect",
      APPLY_EFFECT,
    );
    expect(applied.created).toBe(true);

    // Proven history is never rewritten: a second acknowledge refuses.
    expect(driver.acknowledgeUnknown("u1", "reconciled")).toBe(false);
  });

  it("holds every mutation under a session-scoped UNKNOWN", async () => {
    seedUnknown("u2", "project.open", "session");
    const driver = makeDriver();
    await driver.start();

    await expect(driver.call("layer.applyEffect", APPLY_EFFECT)).rejects.toBeInstanceOf(
      UnknownScopeHoldError,
    );
    await expect(
      driver.call("comp.renderFrame", { comp: "Main", frame: 0, outputDir: sessionRoot }),
    ).rejects.toBeInstanceOf(UnknownScopeHoldError);
    await expect(driver.call("app.info")).resolves.toBeDefined();
  });

  it("holds only its own scope under a shared-resource UNKNOWN", async () => {
    seedUnknown("u3", "comp.renderFrame", "shared-resource");
    const driver = makeDriver();
    await driver.start();

    // A target-scoped mutation is provably independent of the render queue.
    await expect(
      driver.call<{ created: boolean }>("layer.applyEffect", APPLY_EFFECT),
    ).resolves.toMatchObject({ created: true });

    await expect(
      driver.call("comp.renderFrame", { comp: "Main", frame: 0, outputDir: sessionRoot }),
    ).rejects.toBeInstanceOf(UnknownScopeHoldError);

    expect(driver.acknowledgeUnknown("u3", "reconciled")).toBe(true);
    await expect(
      driver.call("comp.renderFrame", { comp: "Main", frame: 0, outputDir: sessionRoot }),
    ).resolves.toBeDefined();
  });

  it("never holds on settled or timed-out records", async () => {
    // `timed-out` inside the driver's own epoch may still deliver a late
    // result, so it does not hold; `settled` is proven. (A timed-out
    // record from a *previous* epoch becomes `unknown` at handoff and
    // does hold — that transition is the store's own contract.)
    seedUnknown("ok1", "layer.applyEffect", "target", "settled");
    const driver = makeDriver();
    await driver.start();

    await expect(
      driver.call<{ created: boolean }>("layer.applyEffect", APPLY_EFFECT),
    ).resolves.toMatchObject({ created: true });
    expect(driver.acknowledgeUnknown("ok1", "discarded")).toBe(false);
  });

  it("exempts app.quit so a held session can still be left", async () => {
    seedUnknown("u4", "project.open", "session");
    const driver = makeDriver();
    await driver.start();

    const result = await driver.stop({ unsavedChanges: "discard" });
    expect(result.quit).toBe(true);
  });

  it("refuses invalid dispositions and unknown ids honestly", async () => {
    const driver = makeDriver();
    await driver.start();

    expect(() =>
      driver.acknowledgeUnknown("missing", "reconciled"),
    ).not.toThrow();
    expect(driver.acknowledgeUnknown("missing", "reconciled")).toBe(false);
    expect(() =>
      driver.acknowledgeUnknown("x", "guessed" as "reconciled"),
    ).toThrow(TypeError);
  });
});

describe("GUI-lane UNKNOWN hold (#511)", () => {
  it("holds registry-declared GUI mutations through session telemetry", async () => {
    seedUnknown("u-gui", "layer.applyEffect", "session");
    const driver = makeDriver();
    await driver.start();
    const { Session } = await import("../../../src/api/lifecycle/session.js");
    const session = new Session(
      driver,
      new TraceRecorder({ file: join(sessionRoot, "trace-session.jsonl") }),
    );

    let ran = false;
    await expect(
      session.telemetry.run("windowOps.resize", () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(UnknownScopeHoldError);
    expect(ran).toBe(false);

    // Dynamic input ops resolve through INPUT_OPERATION_GATES: a
    // mutate-gui kind is held, an observe kind is not.
    await expect(
      session.telemetry.run("input.mouse-click", () => {}),
    ).rejects.toBeInstanceOf(UnknownScopeHoldError);
    await expect(
      session.telemetry.run("input.clipboard-read", () => "ok"),
    ).resolves.toBe("ok");

    // Observe-class GUI ops continue while the hold stands — reconcile
    // reads must stay possible.
    await expect(
      session.telemetry.run("windowOps.state", () => "state"),
    ).resolves.toBe("state");

    // Acknowledging the UNKNOWN releases the GUI lane too.
    expect(driver.acknowledgeUnknown("u-gui", "discarded")).toBe(true);
    await expect(
      session.telemetry.run("windowOps.resize", () => "done"),
    ).resolves.toBe("done");
  });

  it("does not hold GUI mutations under a shared-resource UNKNOWN", async () => {
    seedUnknown("u-shared", "app.render", "shared-resource");
    const driver = makeDriver();
    await driver.start();
    const { Session } = await import("../../../src/api/lifecycle/session.js");
    const session = new Session(
      driver,
      new TraceRecorder({ file: join(sessionRoot, "trace-session2.jsonl") }),
    );

    await expect(
      session.telemetry.run("menuBar.invoke", () => "invoked"),
    ).resolves.toBe("invoked");
  });
});
