import { extractDialogContent } from "../platform/dialog-taxonomy.js";

export type CuaModalTarget = {
  readonly pid: number;
  readonly windowId: number;
  readonly generation: string;
  readonly snapshotId: string;
};

export type CuaModalDiagnosis = {
  readonly status: "target-mismatch" | "insufficient-evidence" | "cache-warning" | "unknown-dialog";
  readonly dialogClass: string | null;
  readonly code: string | null;
  readonly action: "hold";
  readonly nextAction: string;
};

const NEXT_ACTION = {
  "target-mismatch": "Keep the hold in place; the recorded target identities disagree.",
  "insufficient-evidence": "Keep the hold in place; independently recorded identity and a complete dialog body are required.",
  "cache-warning": "Report the cache-capacity notice without interacting with the dialog. Preserve the existing hold.",
  "unknown-dialog": "Preserve the hold and leave the dialog untouched; its class is not established.",
} as const;

const INCOMPLETE_FIELDS = [
  "degraded_reason", "truncation_reason", "since_status", "since",
  "partial", "diff", "query", "element_query",
] as const;

function result(
  status: CuaModalDiagnosis["status"], dialogClass: string | null = null, code: string | null = null,
): CuaModalDiagnosis {
  return { status, dialogClass, code, action: "hold", nextAction: NEXT_ACTION[status] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalIdentity(
  record: Record<string, unknown>, expected: CuaModalTarget,
): "target-mismatch" | "insufficient-evidence" | null {
  const fields = [
    ["pid", expected.pid], ["owner_pid", expected.pid],
    ["window_id", expected.windowId], ["ax_host_window_id", expected.windowId],
    ["generation", expected.generation], ["snapshot_id", expected.snapshotId],
  ] as const;
  for (const [key, wanted] of fields) {
    if (!(key in record)) continue;
    const actual = record[key];
    if (!(typeof wanted === "number" ? isId(actual) : isNonblank(actual))) {
      return "insufficient-evidence";
    }
    if (actual !== wanted) return "target-mismatch";
  }
  if ("element_token" in record) {
    const token = record.element_token;
    if (typeof token !== "string" || !/^[^:]+:\d+$/u.test(token)) return "insufficient-evidence";
    if (token.split(":", 1)[0] !== expected.snapshotId) return "target-mismatch";
  }
  return null;
}

function isPartial(record: Record<string, unknown>): boolean {
  return INCOMPLETE_FIELDS.some((key) => key in record) ||
    ("truncated" in record && record.truncated !== false) ||
    ("elements_complete" in record && record.elements_complete !== true) ||
    ("mode" in record && record.mode !== "full");
}

/**
 * Classifies saved modal evidence offline. Consistent metadata does not prove
 * the identity of a live window or authorize input, recovery, or replay.
 */
export function diagnoseCuaModal(expected: CuaModalTarget, capture: unknown): CuaModalDiagnosis {
  if (!isRecord(expected) || !isId(expected.pid) || !isId(expected.windowId) ||
      !isNonblank(expected.generation) || !isNonblank(expected.snapshotId) ||
      !isRecord(capture) || !isNonblank(capture.generation) ||
      !isRecord(capture.window) || !isRecord(capture.state)) {
    return result("insufficient-evidence");
  }
  const { window, state } = capture;
  if (!isId(window.pid) || !isId(window.window_id) ||
      !isId(state.pid) || !isId(state.window_id) || !isNonblank(state.snapshot_id)) {
    return result("insufficient-evidence");
  }
  for (const record of [capture, window, state]) {
    const issue = optionalIdentity(record, expected);
    if (issue !== null) return result(issue);
  }
  if (window.kind !== "dialog" || state.elements_complete !== true || state.truncated !== false ||
      [capture, window, state].some(isPartial) ||
      !Array.isArray(state.elements) || !Array.isArray(state.observations)) {
    return result("insufficient-evidence");
  }

  const rows = [...state.elements, ...state.observations] as unknown[];
  const checkedRows: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return result("insufficient-evidence");
    const issue = optionalIdentity(row, expected);
    if (issue !== null) return result(issue);
    if (isPartial(row)) return result("insufficient-evidence");
    checkedRows.push(row);
  }

  if (typeof window.title !== "string") return result("insufficient-evidence");
  const texts = new Set<string>();
  for (const row of checkedRows) {
    if (row.role !== "AXStaticText") continue;
    for (const text of [row.value, row.label]) {
      if (isNonblank(text)) texts.add(text);
    }
  }
  if (texts.size === 0) return result("insufficient-evidence");

  const dialog = extractDialogContent({
    title: window.title, role: "AXWindow", subrole: "AXDialog",
    blocking: true, buttons: [], texts: [...texts],
  });
  if (dialog.dialogClass === "after-effects-disk-cache-warning" && dialog.tier === "report-only") {
    return result("cache-warning", dialog.dialogClass, dialog.code);
  }
  return result("unknown-dialog", null, "A8N-SEC-001");
}
