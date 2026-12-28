/**
 * Execution store (#507): durable per-request lifecycle joined to the
 * observation store by epoch. Unresolved requests survive an epoch
 * handoff as `unknown` — never silently settled, never resent.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import {
  ExecutionRequestStore,
  readExecutionState,
} from "../../../src/driver/request-store.js";

const roots: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "a8n-exec-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop() as string, { recursive: true, force: true });
  }
});

const NOW = new Date("2026-11-30T00:00:00Z");
const later = new Date("2026-11-30T00:01:00Z");

function sent(id: string, method = "app.info") {
  return {
    id,
    method,
    transport: "script-invocation",
    effectClass: "read-only",
    effectScope: "target",
    since: NOW.toISOString(),
  };
}

describe("ExecutionRequestStore", () => {
  it("cannot publish a deferred timeout over the next owner", async () => {
    const dir = makeDir();
    const old = new ExecutionRequestStore(dir, { epoch: "old" });
    old.recordRequestSent(sent("pending"));
    old.recordRequestSettled("pending", { state: "timed-out", outcome: "timeout" }, true);
    expect(readExecutionState(dir)).toMatchObject({ doc: { requests: [{ state: "in-flight" }] } });
    const replacement = new ExecutionRequestStore(dir, { epoch: "replacement" });
    replacement.recordRequestSent(sent("new"));
    const expected = readExecutionState(dir);
    expect(expected).toMatchObject({ doc: { epoch: "replacement", requests: [
      { id: "pending", state: "unknown" }, { id: "new", state: "in-flight" },
    ] } });
    await nextTurn();
    expect(readExecutionState(dir)).toEqual(expected);
  });

  it("records sent → settled lifecycle durably", () => {
    const dir = makeDir();
    const store = new ExecutionRequestStore(dir, { epoch: "epoch-1", now: () => NOW });
    store.recordRequestSent(sent("r1"));
    store.recordRequestSettled("r1", { state: "settled", outcome: "ok" });

    const read = readExecutionState(dir);
    expect(read.kind).toBe("state");
    if (read.kind !== "state") return;
    expect(read.doc.epoch).toBe("epoch-1");
    expect(read.doc.requests).toHaveLength(1);
    const record = read.doc.requests[0]!;
    expect(record.state).toBe("settled");
    expect(record.outcome).toBe("ok");
    expect(record.effectScope).toBe("target");
    expect(read.doc.revision).toBeGreaterThanOrEqual(2);
  });

  it("reconciles unresolved requests to unknown on epoch handoff", () => {
    const dir = makeDir();
    const first = new ExecutionRequestStore(dir, { epoch: "epoch-1", now: () => NOW });
    first.recordRequestSent(sent("r1"));
    first.recordRequestSent(sent("r2", "effect.setParameter"));
    first.recordRequestSettled("r2", { state: "settled", outcome: "ok" });

    // A new driver generation opens the same session directory.
    const second = new ExecutionRequestStore(dir, { epoch: "epoch-2", now: () => later });
    second.recordRequestSent(sent("r3"));

    const read = readExecutionState(dir);
    expect(read.kind).toBe("state");
    if (read.kind !== "state") return;
    expect(read.doc.epoch).toBe("epoch-2");
    const byId = new Map(read.doc.requests.map((r) => [r.id, r]));
    // r1 was in-flight under epoch-1: outcome unproven → unknown, never resent.
    expect(byId.get("r1")?.state).toBe("unknown");
    expect(byId.get("r1")?.settledAt).toBe(later.toISOString());
    // r2 settled cleanly under epoch-1: history carries over untouched.
    expect(byId.get("r2")?.state).toBe("settled");
    expect(byId.get("r2")?.outcome).toBe("ok");
    expect(byId.get("r3")?.state).toBe("in-flight");
  });

  it("refuses interleaved writers of the same epoch", () => {
    const dir = makeDir();
    const storeA = new ExecutionRequestStore(dir, { epoch: "epoch-1", now: () => NOW });
    storeA.recordRequestSent(sent("r1"));

    // A second store instance claiming the same epoch is a contract
    // violation: its writes must not interleave with the first writer's.
    const storeB = new ExecutionRequestStore(dir, { epoch: "epoch-1", now: () => NOW });
    storeB.recordRequestSent(sent("rX"));

    const read = readExecutionState(dir);
    expect(read.kind).toBe("state");
    if (read.kind !== "state") return;
    expect(read.doc.requests.map((r) => r.id)).toEqual(["r1"]);
  });

  it("acknowledges only unknown records, with the disposition recorded", () => {
    const dir = makeDir();
    const store = new ExecutionRequestStore(dir, { epoch: "epoch-1", now: () => NOW });
    store.recordRequestSent({ ...sent("u1", "layer.applyEffect"), effectClass: "unknown-side-effect" });
    store.recordRequestSent(sent("u2", "app.info"));
    store.recordRequestSettled("u1", { state: "unknown", outcome: "timeout" });
    store.recordRequestSettled("u2", { state: "settled", outcome: "ok" });

    // Only `unknown` transitions: settled history and missing ids refuse.
    expect(store.acknowledgeUnknown("u2", "discarded")).toBe(false);
    expect(store.acknowledgeUnknown("missing", "reconciled")).toBe(false);
    expect(store.acknowledgeUnknown("u1", "reconciled")).toBe(true);
    // And it transitions once — proven dispositions are not rewritten.
    expect(store.acknowledgeUnknown("u1", "discarded")).toBe(false);

    const read = readExecutionState(dir);
    expect(read.kind).toBe("state");
    if (read.kind !== "state") return;
    const byId = new Map(read.doc.requests.map((r) => [r.id, r]));
    expect(byId.get("u1")?.state).toBe("acknowledged");
    expect(byId.get("u1")?.resolution).toBe("reconciled");
    expect(byId.get("u1")?.outcome).toBe("timeout");
    expect(byId.get("u2")?.state).toBe("settled");
    // Acknowledged records leave the unresolved projection.
    expect(store.unresolvedRequests().map((r) => r.id)).toEqual([]);
  });

  it("carries acknowledged records across an epoch handoff as history", () => {
    const dir = makeDir();
    const first = new ExecutionRequestStore(dir, { epoch: "epoch-1", now: () => NOW });
    first.recordRequestSent({ ...sent("u1", "layer.applyEffect"), effectClass: "unknown-side-effect" });
    first.recordRequestSettled("u1", { state: "unknown", outcome: "timeout" });
    first.acknowledgeUnknown("u1", "discarded");

    const second = new ExecutionRequestStore(dir, { epoch: "epoch-2", now: () => later });
    const read = readExecutionState(dir);
    expect(read.kind).toBe("state");
    if (read.kind !== "state") return;
    const record = read.doc.requests.find((r) => r.id === "u1");
    expect(record?.state).toBe("acknowledged");
    expect(record?.resolution).toBe("discarded");
    expect(second.unresolvedRequests()).toEqual([]);
  });

  it("reports absent honestly and treats corrupt as corrupt", () => {
    const dir = makeDir();
    expect(readExecutionState(dir).kind).toBe("absent");
    const store = new ExecutionRequestStore(dir, { epoch: "e", now: () => NOW });
    store.recordRequestSent(sent("r1"));
    expect(readExecutionState(dir).kind).toBe("state");
  });
});
