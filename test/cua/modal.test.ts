import { describe, expect, it } from "vitest";

import { diagnoseCuaModal, type CuaModalTarget } from "../../src/index.js";

// Manual transcription from the separate saved PNG (#722 comment 8190303942).
// The envelope below is synthetic, not captured AX or a proven Cua response.
const CACHE_WARNING = "ディスクキャッシュフォルダーが存在するドライブには、環境設定で指定されている容量をすべて保存できるだけの空き容量がありません。空き容量を増やすか、ディスク環境設定でフォルダーまたは最大ディスクキャッシュサイズを変更してください。";
const TARGET = { pid: 417, windowId: 43, generation: "generation-a", snapshotId: "snapshot-a" } satisfies CuaModalTarget;
const CACHE_OUTCOME = { status: "cache-warning", dialogClass: "after-effects-disk-cache-warning", code: null, action: "hold" };

function capture(
  state: Readonly<Record<string, unknown>> = {},
  window: Readonly<Record<string, unknown>> = {},
) {
  const identity = { pid: TARGET.pid, window_id: TARGET.windowId };
  return {
    generation: TARGET.generation,
    window: { ...identity, kind: "dialog", title: "警告", ...window },
    state: {
      ...identity, snapshot_id: TARGET.snapshotId, elements_complete: true, truncated: false,
      elements: [{ role: "AXStaticText", value: CACHE_WARNING }],
      observations: [],
      ...state,
    },
  };
}

describe("diagnoseCuaModal", () => {
  it("classifies the transcribed notice in elements without exposing the body or a control", () => {
    const diagnosis = diagnoseCuaModal(TARGET, capture());
    expect(diagnosis).toEqual({ ...CACHE_OUTCOME, nextAction: expect.any(String) });
    expect(JSON.stringify(diagnosis)).not.toContain(CACHE_WARNING);
  });

  it("classifies a static-text label from matching observations", () => {
    expect(diagnoseCuaModal(TARGET, capture({
      elements: [{ role: "AXButton", label: "OK", element_token: `${TARGET.snapshotId}:3` }],
      observations: [{
        role: "AXStaticText", label: CACHE_WARNING, owner_pid: TARGET.pid, ax_host_window_id: TARGET.windowId,
      }],
    }))).toMatchObject(CACHE_OUTCOME);
  });

  it.each([
    { degraded_reason: "missing AX" }, { truncation_reason: "budget" }, { truncated: true },
    { since_status: "unchanged" }, { elements_complete: false }, { elements_complete: undefined },
    { mode: "partial" }, { partial: true }, { diff: [] }, { query: "label" },
    { mode: "query" }, { observations: null }, { elements: [null] },
  ])("refuses incomplete capture state %j", (state) => {
    expect(diagnoseCuaModal(TARGET, capture(state))).toMatchObject({
      status: "insufficient-evidence", dialogClass: null, code: null, action: "hold",
    });
  });

  it.each([
    { ...capture(), elements_complete: false },
    capture({ elements: [{ role: "AXStaticText", value: CACHE_WARNING, truncated: true }] }),
    capture({ elements: [{ role: "AXStaticText", value: CACHE_WARNING, element_token: "snapshot-a:bad" }] }),
  ])("refuses contradictory completeness flags and malformed element tokens", (input) => {
    expect(diagnoseCuaModal(TARGET, input)).toMatchObject({
      status: "insufficient-evidence", dialogClass: null, code: null, action: "hold",
    });
  });

  it.each([
    null, [], {}, capture({ pid: "417" }), capture({ window_id: 0 }),
    capture({ snapshot_id: " " }), capture({ pid: undefined }), capture({}, { window_id: NaN }),
    capture({}, { kind: "standard" }), capture({}, { title: null }),
    { ...capture(), generation: "" },
  ])("refuses a missing or malformed capture", (input) => {
    expect(diagnoseCuaModal(TARGET, input).status).toBe("insufficient-evidence");
  });

  it.each([
    { ...TARGET, pid: -1 }, { ...TARGET, windowId: Number.MAX_SAFE_INTEGER + 1 },
    { ...TARGET, windowId: 43.5 }, { ...TARGET, generation: " " }, { ...TARGET, snapshotId: "" },
  ])("refuses malformed expected identity %j", (expected) => {
    expect(diagnoseCuaModal(expected, capture()).status).toBe("insufficient-evidence");
  });

  it.each([
    { ...capture(), generation: "previous-generation" },
    capture({ pid: 418 }), capture({ window_id: 44 }), capture({ snapshot_id: "previous-snapshot" }),
    capture({}, { pid: 418 }), capture({}, { window_id: 44 }), capture({}, { owner_pid: 418 }),
    capture({ ax_host_window_id: 44 }),
    capture({ elements: [{ role: "AXStaticText", window_id: 44, value: CACHE_WARNING }] }),
    capture({ observations: [{ role: "AXButton", owner_pid: 418 }] }),
    capture({ observations: [{ role: "AXStaticText", snapshot_id: "old" }] }),
    capture({ elements: [{ role: "AXStaticText", value: CACHE_WARNING, element_token: "previous-snapshot:3" }] }),
  ])("rejects a different or stale target even with recognizable wording", (input) => {
    expect(diagnoseCuaModal(TARGET, input)).toMatchObject({
      status: "target-mismatch", dialogClass: null, code: null, action: "hold",
    });
  });

  it("checks all row identities before reading dialog text", () => {
    const input = capture({
      elements: [{
        role: "AXStaticText",
        get value(): string { throw new Error("text inspected before attribution"); },
      }],
      observations: [{ pid: TARGET.pid + 1 }],
    });
    expect(diagnoseCuaModal(TARGET, input).status).toBe("target-mismatch");
  });

  it("uses neither titles nor buttons, editable fields, markdown, or images as the body", () => {
    const result = diagnoseCuaModal(TARGET, capture({
      elements: [
        { role: "AXButton", label: CACHE_WARNING },
        { role: "AXTextField", value: CACHE_WARNING },
        { role: "AXStaticText", value: " " },
      ],
      observations: [{ markdown: CACHE_WARNING, image: CACHE_WARNING }],
      tree_markdown: CACHE_WARNING,
      screenshot: CACHE_WARNING,
    }, { title: CACHE_WARNING }));
    expect(result).toMatchObject({ status: "insufficient-evidence", action: "hold" });
  });

  it.each([
    "A project token is private", "ae-a8n: close me",
    "The disk cache cannot write frames: EDQUOT",
    `${CACHE_WARNING} 書き込みに失敗しました。`,
  ])("reports other dialogs as unknown and never echoes their text", (text) => {
    const diagnosis = diagnoseCuaModal(TARGET, capture({
      elements: [{ role: "AXStaticText", value: text }],
    }, { title: "private window title" }));
    expect(diagnosis).toEqual({
      status: "unknown-dialog", dialogClass: null, code: "A8N-SEC-001", action: "hold",
      nextAction: expect.any(String),
    });
    expect(JSON.stringify(diagnosis)).not.toContain(text);
    expect(JSON.stringify(diagnosis)).not.toContain("private window title");
  });
});
