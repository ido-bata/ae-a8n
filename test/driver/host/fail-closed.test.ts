/**
 * Exercises the shipped ES3 host without an AE installation. The only fake
 * components are the application object model and ExtendScript I/O.
 * A failed response publication must never be mistaken for a completed call.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FakeFile,
  failFileClosesAt,
  failNextFileCloses,
  failNextFileWrites,
  failNextRenames,
  resetFileFaults,
  resetRenameFaults,
  runHostScript,
  type HostGlobals,
} from "../../../src/testing/fake-ae/es3-runtime.js";
import {
  FakeApplication,
  FakeProject,
  createDefaultComp,
  createFakeGlobals,
} from "../../../src/testing/fake-ae/object-model.js";

const HOST_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "host", "a8n.js");

let root: string;
let app: FakeApplication;
let sequence: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "a8n-host-contract-"));
  app = new FakeApplication();
  app.project.load(createDefaultComp(), null);
  sequence = 0;
  resetFileFaults();
  resetRenameFaults();
});

afterEach(() => {
  resetFileFaults();
  resetRenameFaults();
  rmSync(root, { recursive: true, force: true });
});

function dispatch(method: string, params: Record<string, unknown> = {}) {
  const id = String(++sequence);
  const requestPath = join(root, `request-${id}.json`);
  const resultPath = join(root, `result-${id}.json`);
  writeFileSync(requestPath, JSON.stringify({
    v: 1,
    id,
    method,
    params,
    timeoutMs: 5000,
  }));
  const globals: HostGlobals = {
    ...createFakeGlobals(app),
    __a8n: { request: requestPath, result: resultPath },
  };
  const execution = runHostScript(HOST_SCRIPT, globals);
  const result = existsSync(resultPath)
    ? JSON.parse(readFileSync(resultPath, "utf-8")) as {
      ok: boolean;
      result?: unknown;
      error?: { name: string; message: string };
    }
    : null;
  return { execution, result, resultPath };
}

describe("ES3 host failure safety (#265)", () => {
  it("publishes a normally completed response", () => {
    const reply = dispatch("app.info");
    expect(reply.execution.success).toBe(true);
    expect(reply.result?.ok).toBe(true);
  });

  it("never publishes a staging file when File.write returns false", () => {
    failNextFileWrites(1);
    const reply = dispatch("app.info");
    expect(reply.execution.success).toBe(false);
    expect(reply.result).toBeNull();
    expect(existsSync(reply.resultPath)).toBe(false);
  });

  it("never publishes a staging file when File.close returns false", () => {
    failNextFileCloses(1);
    const reply = dispatch("app.info");
    expect(reply.execution.success).toBe(false);
    expect(reply.result).toBeNull();
    expect(existsSync(reply.resultPath)).toBe(false);
  });

  it("removes a directly written result when its close fails", () => {
    // Every rename fails, so publishResult falls back to a direct write;
    // that write's close then reports failure. Before the fix the complete
    // ok:true envelope stayed at resultPath and read as a success while the
    // host reported failure — and the staging file was left behind.
    const id = String(++sequence);
    const requestPath = join(root, `request-${id}.json`);
    const resultPath = join(root, `result-${id}.json`);
    writeFileSync(
      requestPath,
      JSON.stringify({ v: 1, id, method: "app.info", params: {}, timeoutMs: 5000 }),
    );
    failNextRenames(3); // PUBLISH_ATTEMPTS in the host script
    failFileClosesAt(resultPath, 1);
    const globals: HostGlobals = {
      ...createFakeGlobals(app),
      __a8n: { request: requestPath, result: resultPath },
    };
    const execution = runHostScript(HOST_SCRIPT, globals);
    expect(execution.success).toBe(false);
    expect(existsSync(resultPath)).toBe(false);
    expect(existsSync(resultPath + ".part")).toBe(false);
  });

  it("does not report project.close success after a cancelled dialog", () => {
    Object.defineProperty(app.project, "close", { value: () => false, configurable: true });
    const reply = dispatch("project.close", { save: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({
      ok: false,
      error: { name: "ProjectCloseCancelled" },
    });
  });

  it("quits when the dirty project is closed under discard", () => {
    app.project.dirty = true;
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({ ok: true, result: { quitting: true } });
    expect(app.quitCount).toBe(1);
    expect(app.project.dirty).toBe(false);
  });

  it("does not quit when the discard close itself is refused (#443)", () => {
    // A Project.close that answers false leaves the dirty project in place;
    // app.quit after that would stall on AE's own save prompt. The host
    // must fail fast instead — the session stays open for a retry.
    app.project.dirty = true;
    app.project.refuseClose = true;
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({
      ok: false,
      error: { name: "UnsavedChangesError" },
    });
    expect(app.quitCount).toBe(0);
    expect(app.project.dirty).toBe(true);
  });

  it("closes a dirty successor project before quitting (#464)", () => {
    // AE keeps an untitled project after the last one closes, and that
    // successor can itself be dirty: left in place it puts AE's save prompt
    // in front of app.quit — the hung-quit signature #443 chased. The host
    // must sweep whatever `app.project` reports after the discard close.
    app.project.dirty = true;
    const successor = new FakeProject();
    successor.dirty = true;
    const originalClose = app.project.close.bind(app.project);
    Object.defineProperty(app.project, "close", {
      value: (options: number) => {
        const closed = originalClose(options);
        app.project = successor;
        return closed;
      },
      configurable: true,
    });
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({ ok: true, result: { quitting: true } });
    expect(app.quitCount).toBe(1);
    expect(successor.dirty).toBe(false);
  });

  it("closes a file-backed successor project before quitting (#464)", () => {
    // A successor that is still backed by a file means the close did not
    // fully take; it is closed too rather than left for app.quit to prompt on.
    app.project.dirty = true;
    const successor = new FakeProject();
    successor.file = new FakeFile(join(root, "successor.aep"));
    const originalClose = app.project.close.bind(app.project);
    Object.defineProperty(app.project, "close", {
      value: (options: number) => {
        const closed = originalClose(options);
        app.project = successor;
        return closed;
      },
      configurable: true,
    });
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({ ok: true, result: { quitting: true } });
    expect(app.quitCount).toBe(1);
    expect(successor.file).toBeNull();
  });

  it("refuses to quit when a successor project cannot be closed (#464)", () => {
    // The sweep is bounded: a successor that stays promptable past the
    // attempts fails fast with UnsavedChangesError instead of letting
    // app.quit stall on AE's own save prompt.
    app.project.dirty = true;
    const stuck = new FakeProject();
    stuck.dirty = true;
    stuck.refuseClose = true;
    const originalClose = app.project.close.bind(app.project);
    Object.defineProperty(app.project, "close", {
      value: (options: number) => {
        const closed = originalClose(options);
        app.project = stuck;
        return closed;
      },
      configurable: true,
    });
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({
      ok: false,
      error: { name: "UnsavedChangesError" },
    });
    expect(app.quitCount).toBe(0);
    expect(stuck.dirty).toBe(true);
  });

  it("quits when the closed project's own reference is invalidated (#471)", () => {
    // AE 27 invalidates the Project object on close: `app.project` keeps
    // answering with the same stale reference and every property read on it
    // throws ReferenceError. The close took, so the stale reference must
    // read as clean — not as the ReferenceError that failed session close
    // on every RC attempt-5 run.
    app.project.dirty = true;
    const project = app.project;
    let dirtyValue = true;
    let closed = false;
    const invalidRead = (): never => {
      const error = new Error("object is invalid") as Error & { name: string };
      error.name = "ReferenceError";
      throw error;
    };
    Object.defineProperty(project, "dirty", {
      get: () => {
        if (closed) {
          invalidRead();
        }
        return dirtyValue;
      },
      set: (value: boolean) => {
        dirtyValue = value;
      },
      configurable: true,
    });
    const originalClose = project.close.bind(project);
    Object.defineProperty(project, "close", {
      value: (options: number) => {
        const result = originalClose(options);
        closed = true;
        return result;
      },
      configurable: true,
    });
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({ ok: true, result: { quitting: true } });
    expect(app.quitCount).toBe(1);
  });

  it("quits when app.project itself reads as an invalidated reference (#471)", () => {
    // A previous close can leave `app.project` answering an invalidated
    // object — or throwing on the read. Either way there is no project
    // left that could put a save prompt in front of the quit.
    Object.defineProperty(app, "project", {
      get: () => {
        const error = new Error("object is invalid") as Error & { name: string };
        error.name = "ReferenceError";
        throw error;
      },
      configurable: true,
    });
    const reply = dispatch("app.quit", { discardUnsavedChanges: true });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({ ok: true, result: { quitting: true } });
    expect(app.quitCount).toBe(1);
  });

  it("does not open over a dirty project when the discard close is refused (#443)", () => {
    app.project.dirty = true;
    app.project.refuseClose = true;
    const file = join(root, "other.aep");
    writeFileSync(file, "fake");
    const reply = dispatch("project.open", {
      path: file,
      discardUnsavedChanges: true,
    });
    expect(reply.execution.success).toBe(true);
    expect(reply.result).toMatchObject({
      ok: false,
      error: { name: "UnsavedChangesError" },
    });
    expect(app.openedPaths).toHaveLength(0);
  });

  it.each([
    { fontSize: 0 },
    { fontSize: "big" },
    { fillColor: [1, "bad", 0] },
    { position: [10] },
    { position: [10, Number.NaN] },
  ])("rejects invalid comp.addText arguments before a layer exists (%j)", (invalid) => {
    const comp = app.project.item(1);
    if (comp === undefined) throw new Error("missing test composition");
    const before = comp.numLayers;
    const reply = dispatch("comp.addText", { comp: "Main", text: "Hello", ...invalid });
    expect(reply.execution.success).toBe(true);
    expect(reply.result?.ok).toBe(false);
    expect(comp.numLayers).toBe(before);
  });
});
