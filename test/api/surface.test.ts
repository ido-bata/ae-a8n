/**
 * The public API, exercised exactly as a caller would.
 *
 * Everything runs against the fake host, so this proves the API *contract* —
 * types, error mapping, trace coverage — not that After Effects works.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AfterEffects, EntityNotFoundError } from "../../src/index.js";
import { FakeAfterEffectsTransport } from "../../src/testing/index.js";
import { HostQuitTimeoutError } from "../../src/driver/script-invocation.js";
import { resolveInstall, sortVersionSuffixes, newestAeDirectory } from "../../src/driver/hosts/install-path.js";

let sessionRoot: string;
let transport: FakeAfterEffectsTransport;

beforeEach(() => {
  sessionRoot = mkdtempSync(join(tmpdir(), "a8n-api-"));
  transport = new FakeAfterEffectsTransport();
});

afterEach(() => {
  rmSync(sessionRoot, { recursive: true, force: true });
});

function launch(): Promise<AfterEffects> {
  return AfterEffects.launch({ sessionRoot, transport });
}

async function openedProject(ae: AfterEffects) {
  const path = join(sessionRoot, "fixture.aep");
  writeFileSync(path, "fake");
  return ae.openProject(path);
}

describe("the documented flow", () => {
  it("runs launch → open → comp → layer → effect → parameter → render → close", async () => {
    const ae = await launch();
    expect(ae.info().version).toBe("26.0.0");

    const project = await openedProject(ae);
    const comp = await project.comp("Main");
    const layer = await comp.layer("Solid 1");

    const effect = await layer.effects.apply("ADBE Fake Gaussian Blur");
    const applied = await effect.parameter("Amount").set(50);
    expect(applied).toBe(50);

    const frame = await comp.renderFrame(0);
    expect(frame.frame).toBe(0);
    expect(readFileSync(frame.path).subarray(1, 4).toString("ascii")).toBe("PNG");

    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
    expect(transport.closed).toBe(true);
  });

  it("writes renders under the session's artifact directory", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");
    const frame = await comp.renderFrame(3, { subdirectory: "smoke" });

    expect(frame.path.startsWith(ae.artifactsDir)).toBe(true);
    // The fake host joins with "/" where a real AE reports a native path, so
    // compare separators-normalised; on Windows this is `smoke/Main…` vs `smoke\Main…`.
    expect(normalize(frame.path)).toContain(join("smoke", "Main.00003.png"));
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });

  it("makes a parameter change observable in the rendered pixels", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");
    const layer = await comp.layer("Solid 1");
    const effect = await layer.effects.apply("ADBE Fake Gaussian Blur");

    const before = await comp.renderFrame(0);
    await effect.parameter("Amount").set(50);
    const after = await comp.renderFrame(0, { subdirectory: "after" });

    // The fake render is a function of the effect parameters, so a
    // configuration change must change the image. This is the property a real
    // plugin test would assert; here it proves the write reached the model the
    // render reads from.
    expect(readFileSync(before.path).equals(readFileSync(after.path))).toBe(false);
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });
});

describe("typed errors", () => {
  it("reports a host failure during comp lookup as itself, not as not-found", async () => {
    // The host once called `project.itemByName`, which a real AE does not
    // have; the API turned that ReferenceError into "composition not found".
    const ae = await launch();
    const project = await openedProject(ae);
    (transport.app as { project: unknown }).project = null;

    const error = await project.comp("Main").then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).not.toBeInstanceOf(EntityNotFoundError);
    expect(error).toMatchObject({ name: "AfterEffectsError", message: expect.stringMatching(/no project is open/) });
  });

  it("reports an unknown composition as EntityNotFoundError", async () => {
    const ae = await launch();
    const project = await openedProject(ae);

    await expect(project.comp("Nope")).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(project.comp("Nope")).rejects.toMatchObject({
      kind: "composition",
      op: "project.comp",
    });
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });

  it("reports an unknown layer as EntityNotFoundError", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");

    await expect(comp.layer("Nope")).rejects.toMatchObject({ kind: "layer" });
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });

  it("reports an unknown effect as EntityNotFoundError", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");
    const layer = await comp.layer("Solid 1");

    await expect(layer.effects.get("Not Applied")).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });

  it("keeps the AE error number reachable through the cause chain", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");
    const layer = await comp.layer("Solid 1");

    try {
      await layer.effects.apply("ADBE No Such Plugin");
      expect.unreachable("should have failed");
    } catch (error) {
      const cause = (error as { cause?: { aeError?: number } }).cause;
      expect(cause?.aeError).toBe(5023);
    }
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });

  it("rejects bad arguments before touching After Effects", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");

    await expect(comp.renderFrame(-1)).rejects.toBeInstanceOf(TypeError);
    await expect(comp.renderFrame(1.5)).rejects.toBeInstanceOf(TypeError);
    await expect(comp.layer("")).rejects.toBeInstanceOf(TypeError);

    const layer = await comp.layer("Solid 1");
    const effect = await layer.effects.apply("ADBE Fake Glow");
    await expect(effect.parameter("Radius").set(Number.NaN)).rejects.toBeInstanceOf(
      TypeError,
    );
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });
  });
});

describe("trace", () => {
  it("records every operation a caller issued", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");
    const layer = await comp.layer("Solid 1");
    const effect = await layer.effects.apply("ADBE Fake Gaussian Blur");
    await effect.parameter("Amount").set(50);
    await comp.renderFrame(0);
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });

    const ops = ae.traceEvents.map((event) => event.op);
    expect(ops).toContain("project.open");
    expect(ops).toContain("layer.applyEffect");
    expect(ops).toContain("effect.setParameter");
    expect(ops).toContain("comp.renderFrame");
    expect(ops).toContain("session.close");

    // The file and the live view must agree, or the trace is not evidence.
    const onDisk = readFileSync(ae.tracePath, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { op: string });
    expect(onDisk.map((event) => event.op)).toEqual(ops);
  });

  it("redacts anything that looks like a secret", async () => {
    const ae = await launch();
    const comp = await (await openedProject(ae)).comp("Main");
    await comp.renderFrame(0);
    // The session made these edits itself; discarding them is the point.
    await ae.close({ unsavedChanges: "discard" });

    const raw = readFileSync(ae.tracePath, "utf-8");
    expect(raw).not.toMatch(/password|token|secret/i);
  });
});

describe("session lifecycle", () => {
  it("is safe to close twice", async () => {
    const ae = await launch();
    await expect(ae.close()).resolves.toMatchObject({ quit: true });
    await expect(ae.close()).resolves.toMatchObject({ quit: false, reason: "already closed" });
  });

  it("closes the session when `await using` leaves the block", async () => {
    let observed = false;
    {
      await using _ae = await launch();
    }
    observed = transport.closed;
    expect(observed).toBe(true);
  });
});

describe("install discovery", () => {
  it("orders version suffixes with calendar years newest", () => {
    expect(sortVersionSuffixes(["2023", "24.5", "2026", "22.0"])).toEqual([
      "22.0",
      "24.5",
      "2023",
      "2026",
    ]);
  });

  it("picks the newest After Effects directory", () => {
    expect(
      newestAeDirectory([
        "Common",
        "Adobe After Effects 2023",
        "Adobe After Effects 2026",
        "Adobe After Effects Plugins",
        "Adobe Premiere Pro 2026",
      ]),
    ).toBe("Adobe After Effects 2026");
  });

  it("returns null when nothing matches", () => {
    expect(newestAeDirectory(["Common", "Acrobat DC"])).toBeNull();
  });

  it("throws a directed error when no installation is found", () => {
    expect(() => resolveInstall("win32", { root: "/definitely/not/here" })).toThrow(
      /no After Effects installation found/,
    );
  });
});

describe("a relative sessionRoot", () => {
  it("makes a relative sessionRoot absolute before anything is handed to After Effects", async () => {
    // AE resolves a path in a script it is given against its own working
    // directory, not the caller's, so a relative root would send it looking for
    // an entry script that is not there and `launch` would wait out its timeout.
    const relativeRoot = relative(process.cwd(), sessionRoot);
    const ae = await AfterEffects.launch({ sessionRoot: relativeRoot, transport });
    expect(isAbsolute(ae.tracePath)).toBe(true);
    expect(normalize(ae.tracePath)).toBe(normalize(join(sessionRoot, "trace.jsonl")));
    await ae.close();
  });
});

describe("the dialog the GUI fallback exists for", () => {
  it("always carries the marker the fallback's one known class requires", async () => {
    // `KNOWN_DIALOG_CLASSES` recognises `ui.alert` by its static text, which
    // must begin "ae-a8n:". A dialog without the marker would be classified
    // unknown, pressed not at all, and left blocking After Effects for a
    // human — so the marker is put on where the dialog is raised.
    const ae = await launch();
    await ae.showModalDialog("close me");
    await ae.showModalDialog("ae-a8n: already marked");
    expect(transport.alerts).toEqual(["ae-a8n: close me", "ae-a8n: already marked"]);
    await ae.close();
  });

  it("refuses a message that is not a string, before anything is sent", async () => {
    const ae = await launch();
    // A JavaScript caller can pass anything; the host would have coerced a
    // number with String(...) and failed deep inside AE on undefined.
    await expect(ae.showModalDialog(42 as unknown as string)).rejects.toThrow(TypeError);
    expect(transport.alerts).toEqual([]);
    await ae.close();
  });
});

describe("a session that asked for the GUI fallback", () => {
  it("refuses a transport that cannot say which process to recover", async () => {
    // `recover` promises that a blocked call is followed by the fallback. A
    // transport that is not the script transport has no pid to look up, so
    // the fallback would be silently absent: refused here instead.
    await expect(
      AfterEffects.launch({
        sessionRoot,
        transport,
        session: { uid: 501, recover: true },
      }),
    ).rejects.toThrow(/built-in script transport/);
    expect(transport.alerts).toEqual([]);
  });

  it("refuses a recoveryGraceMs that is not a finite, non-negative number", async () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        AfterEffects.launch({ sessionRoot, transport, recoveryGraceMs: bad }),
      ).rejects.toThrow(/recoveryGraceMs must be a non-negative number/);
    }
  });

  it("refuses a session option that is not an object with a valid uid", async () => {
    for (const bad of [null, "501", { uid: 0 }, { uid: 1.5 }, { uid: "501" }, {}]) {
      await expect(
        AfterEffects.launch({
          sessionRoot,
          transport,
          session: bad as never,
        }),
      ).rejects.toThrow(TypeError);
    }
    await expect(
      AfterEffects.launch({ sessionRoot, transport, session: null as never }),
    ).rejects.toThrow(/session must be an object/);
    await expect(
      AfterEffects.launch({ sessionRoot, transport, session: { uid: 0 } }),
    ).rejects.toThrow(/session\.uid must be a positive integer/);
  });

  it("refuses a non-boolean session.recover instead of silently disabling the fallback", async () => {
    await expect(
      AfterEffects.launch({
        sessionRoot,
        transport,
        session: { uid: 501, recover: "true" as never },
      }),
    ).rejects.toThrow(/session\.recover must be a boolean/);
  });
});

describe("a quit that does not take effect", () => {
  it("attaches and persists a quit-blocker GUI observation (#481)", async () => {
    const ae = await launch();
    await openedProject(ae);
    // The transport reports the host still running at the exit deadline —
    // the state `app.quit` leaves behind when a modal holds the quit.
    transport.close = () =>
      Promise.reject(new HostQuitTimeoutError(1, "; the process still owns window(s): \"警告\""));

    const error = await ae.close({ unsavedChanges: "discard" }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ name: "AfterEffectsError" });
    const cause = (error as { cause?: unknown }).cause;
    expect(cause).toBeInstanceOf(HostQuitTimeoutError);
    // The fake transport cannot attest a GUI target, so the observation is
    // an honest `unavailable` — the report still exists and is persisted.
    const observation = (cause as HostQuitTimeoutError).quitObservation as {
      status: string;
    };
    expect(observation.status).toBe("unavailable");
    const reportPath = join(ae.artifactsDir, "quit-blocker-gui-state.json");
    expect(JSON.parse(readFileSync(reportPath, "utf-8"))).toMatchObject({
      status: "unavailable",
    });
  });
});

describe("a host script path that cannot be read", () => {
  it("reports the read failure with its reason, not 'not found'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a8n-hostscript-"));
    try {
      // A directory exists but cannot be read as a script: the refusal must
      // carry the underlying reason rather than claim the file is missing.
      await expect(
        AfterEffects.launch({ sessionRoot, transport, hostScript: dir }),
      ).rejects.toThrow(/host script not readable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the readiness budget", () => {
  class ScriptableFake extends FakeAfterEffectsTransport {
    seen: number | undefined;
    awaitScriptable(timeoutMs: number): Promise<boolean> {
      this.seen = timeoutMs;
      return Promise.resolve(true);
    }
  }

  it("hands the remaining readiness budget to the transport's awaitScriptable", async () => {
    const scripted = new ScriptableFake();
    const ae = await AfterEffects.launch({
      sessionRoot,
      transport: scripted,
      readinessTimeoutMs: 300_000,
    });
    // The spawn phase already spent part of the monotonic budget, so the
    // transport sees what is left — never a renewed full budget.
    expect(scripted.seen).toBeLessThanOrEqual(300_000);
    expect(scripted.seen).toBeGreaterThan(299_000);
    await ae.close();
  });

  it("keeps the driver default when the option is absent", async () => {
    const scripted = new ScriptableFake();
    const ae = await AfterEffects.launch({ sessionRoot, transport: scripted });
    expect(scripted.seen).toBeLessThanOrEqual(180_000);
    expect(scripted.seen).toBeGreaterThan(179_000);
    await ae.close();
  });

  it("refuses a readinessTimeoutMs that is not a positive number", async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        AfterEffects.launch({ sessionRoot, transport, readinessTimeoutMs: bad }),
      ).rejects.toThrow(/readinessTimeoutMs must be a positive number/);
    }
  });
});
