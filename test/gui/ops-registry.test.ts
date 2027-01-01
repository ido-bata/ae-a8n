/**
 * Drift guard for the GUI-lane UNKNOWN-hold registry (#511,
 * src/operations/gui-ops.ts).
 *
 * `guiMutationScope` can only hold an op it knows about: every public
 * GUI surface wraps its entry in `observeOp(telemetry, "<op>", …)`, and
 * the registry maps mutation op strings to their effect scope. A new
 * mutating surface that forgets to register its op string would run
 * straight through an UNKNOWN hold — exactly the gap this test exists
 * to make impossible to merge silently.
 *
 * The check is mechanical, not semantic: it extracts every op string
 * literal (and the two dynamic template families) the public surfaces
 * actually emit, then requires each one to be classified — either as a
 * registry mutation or in OBSERVE_OPS below. Adding a new `observeOp`
 * call site without classifying its op fails here until the author
 * decides which side it belongs on.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { INPUT_OPERATION_GATES, INPUT_OPERATION_KINDS } from "../../src/input/types.js";
import { GUI_MUTATION_OPS, guiMutationScope } from "../../src/operations/gui-ops.js";

const here = dirname(fileURLToPath(import.meta.url));
const apiDir = join(here, "..", "..", "src", "api");

/**
 * Op strings the public surfaces emit that are observe-class by their
 * modules' own `mutate-gui` annotations. This list is the classification
 * counterpart of `GUI_MUTATION_OPS`: a new observe op belongs here, a
 * new mutation op belongs in the registry — never neither.
 */
const OBSERVE_OPS: ReadonlySet<string> = new Set([
  "contextMenu.items",
  "dockedPane.identify",
  "dockedPane.rows",
  "dockedPane.tree",
  "fileDialog.awaitDialog",
  "guiState",
  "input.clipboard-read",
  "input.clipboardRead",
  "input.composition-observe",
  "input.compositionObserve",
  "input.identify",
  "input.ime-mode-query",
  "input.imeModeQuery",
  "menuBar.checkState",
  "menuBar.find",
  "menuBar.list",
  "panel.capture",
  "panel.identify",
  "panel.measure",
  "renderQueue.items",
  "timeline.rows",
  "windowOps.state",
  "workspace.listWorkspaces",
  "workspace.monitorReport",
  "workspace.observe",
  "workspace.verifyRestore",
]);

/** `dragDrop.${request.kind}` kinds — the closed union in dragdrop/types. */
const DRAGDROP_KINDS = ["file-drop", "element-drag"] as const;

function sourceFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? walk(path) : entry.name.endsWith(".ts") ? [path] : [];
    });
  return [...walk(apiDir), join(here, "..", "..", "src", "index.ts")];
}

type OpExtraction =
  | { kind: "literal"; op: string; file: string }
  | { kind: "template"; template: string; file: string };

/**
 * Pull the op argument out of every `observeOp(telemetry, <op>, …)` call.
 * The telemetry argument never contains a top-level comma in this
 * codebase, so the first comma reliably ends it; the op is always the
 * next argument and always a string or template literal.
 */
function extractOps(): OpExtraction[] {
  const found: OpExtraction[] = [];
  const callPattern = /observeOp\(\s*[^,]+,\s*("([^"]*)"|`([^`]*)`)/g;
  for (const file of sourceFiles()) {
    const text = readFileSync(file, "utf-8");
    for (const match of text.matchAll(callPattern)) {
      if (match[2] !== undefined) {
        found.push({ kind: "literal", op: match[2], file });
      } else {
        found.push({ kind: "template", template: match[3] ?? "", file });
      }
    }
  }
  return found;
}

/** Expand template op strings into the concrete ops they can emit. */
function concreteOps(extractions: OpExtraction[]): string[] {
  const ops = new Set<string>();
  const unknownTemplates = new Set<string>();
  for (const entry of extractions) {
    if (entry.kind === "literal") {
      ops.add(entry.op);
      continue;
    }
    const template = entry.template;
    if (template.startsWith("input.")) {
      for (const kind of INPUT_OPERATION_KINDS) {
        ops.add(`input.${kind}`);
      }
    } else if (template.startsWith("dragDrop.")) {
      for (const kind of DRAGDROP_KINDS) {
        ops.add(`dragDrop.${kind}`);
      }
    } else {
      unknownTemplates.add(`${entry.file}: \`${template}\``);
    }
  }
  expect(
    [...unknownTemplates],
    "observeOp template op families must be expanded here — a new dynamic " +
      "family needs its kind set wired into this test",
  ).toEqual([]);
  return [...ops].sort();
}

describe("GUI op registry drift guard (#511)", () => {
  const extractions = extractOps();
  const ops = concreteOps(extractions);

  it("finds the public observeOp surface (sanity: extraction is not vacuous)", () => {
    expect(extractions.length).toBeGreaterThan(40);
    expect(ops.length).toBeGreaterThan(50);
  });

  it("classifies every emitted op: registry mutation or declared observe", () => {
    const unclassified = ops.filter(
      (op) => guiMutationScope(op) === null && !OBSERVE_OPS.has(op),
    );
    expect(
      unclassified,
      "these ops are neither in GUI_MUTATION_OPS (nor resolve through the " +
        "input gate table) nor in OBSERVE_OPS — classify each: mutations " +
        "go in src/operations/gui-ops.ts, observes in this test's list",
    ).toEqual([]);
  });

  it("agrees with the registry: mutation ops resolve to the session scope", () => {
    for (const op of ops) {
      const scope = guiMutationScope(op);
      if (scope === null) {
        continue;
      }
      const registered =
        GUI_MUTATION_OPS.get(op) ??
        (op.startsWith("input.") &&
        INPUT_OPERATION_GATES[op.slice("input.".length) as never] !== undefined
          ? "session"
          : undefined);
      expect(scope, `guiMutationScope("${op}")`).toBe("session");
      expect(registered, `"${op}" resolves as mutation but has no registry row`).toBe(
        "session",
      );
    }
  });

  it("keeps every registry row reachable from a real call site", () => {
    const emitted = new Set(ops);
    const stale = [...GUI_MUTATION_OPS.keys()].filter((op) => !emitted.has(op));
    expect(
      stale,
      "GUI_MUTATION_OPS rows with no observeOp call site — remove or rewire",
    ).toEqual([]);
  });
});
