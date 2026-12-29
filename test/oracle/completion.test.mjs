import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { observeAfterCompletion } from "../../scripts/realhost-oracle/completion.mjs";
import * as protocol from "../../src/protocol/envelope.js";

let root;
const request = {
  v: 1, id: "B", method: "u4.slowComp", timeoutMs: 3000,
  session: { id: "current", require: true }, params: { name: "target" },
};
const result = {
  v: 1, id: "B", ok: true, durationMs: 20000,
  result: { name: "target", execCount: 1 },
};
const publish = (value) => writeFileSync(join(root, "outbox", "B.result.json"), value);
const epoch = (value) => writeFileSync(join(root, "execution.json"), JSON.stringify({ epoch: value }));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "u4-completion-"));
  mkdirSync(join(root, "inbox"));
  mkdirSync(join(root, "outbox"));
  writeFileSync(join(root, "inbox", "B.request.json"), JSON.stringify(request));
  epoch("current");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function scenario(onTick, loseProbe = false) {
  let time = 0;
  const sends = [];
  const completed = observeAfterCompletion({
    root, epoch: "current", id: "B", name: "target", protocol,
    pending: [{ id: "B", method: request.method, state: "timed-out" }],
    baseline: new Set(), deadline: 1250,
    now: () => time,
    wait: (ms) => {
      time += ms;
      onTick(time);
    },
    observe: (deadline) => {
      sends.push(["probe", time, deadline]);
      if (loseProbe) throw new Error("lost probe");
    },
  }).then(() => sends.push(["continue", time]));
  return { completed, sends, now: () => time };
}

it.each([
  ["missing", undefined],
  ["partial", "{"],
  ["foreign", JSON.stringify({ ...result, id: "other" })],
  ["malformed", JSON.stringify({ ...result, v: 2 })],
  ["duplicate", JSON.stringify({ ...result, result: { name: "target", execCount: 2 } })],
  ["old generation", JSON.stringify(result)],
])("sends nothing while B is unresolved: %s", async (kind, raw) => {
  if (kind === "old generation") epoch("other");
  if (raw !== undefined) publish(raw);
  const run = scenario(() => {});
  await expect(run.completed).rejects.toThrow("B UNKNOWN");
  expect(run.sends).toEqual([]);
  expect(run.now()).toBe(1250);
});

it("observes once only after the matching late result replaces a foreign one", async () => {
  publish(JSON.stringify({ ...result, id: "other" }));
  const run = scenario((time) => {
    if (time === 1100) publish(JSON.stringify(result));
  });
  await run.completed;
  expect(run.sends).toEqual([["probe", 1100, 1250], ["continue", 1100]]);
});

it("never retries an unanswered probe or continues to the next leg", async () => {
  publish(JSON.stringify(result));
  const run = scenario(() => {}, true);
  await expect(run.completed).rejects.toThrow("lost probe");
  expect(run.sends).toEqual([["probe", 0, 1250]]);
});

it("does not send at the deadline even when the last wake finds a result", async () => {
  const run = scenario((time) => {
    if (time === 1250) publish(JSON.stringify(result));
  });
  await expect(run.completed).rejects.toThrow("B UNKNOWN");
  expect(run.sends).toEqual([]);
});
