/**
 * The vendored darwin helpers are committed release artifacts (#615), so
 * `--check` — the `prepack` gate — must fail loudly when they are missing,
 * stale or tampered with, on every platform. These tests exercise
 * `checkHelpers` against fixture trees; the last case checks the real
 * checkout so a forgotten `vendor/` commit cannot ship a helper-less
 * tarball again (the 0.7.0 recurrence, #614).
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  MANIFEST_RELPATH,
  checkHelpers,
  manifestFor,
  vendoredHelpers,
} from "../../scripts/prebuild-darwin.mjs";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const tmpRoots: string[] = [];

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "a8n-helpers-check-"));
  tmpRoots.push(root);
  for (const helper of vendoredHelpers()) {
    const source = join(root, helper.sourcePath);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, `// fixture ${helper.sourcePath}\n`, "utf-8");
    const binary = join(root, helper.vendorPath);
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, `fixture-binary-${helper.vendorPath}\n`, "utf-8");
    chmodSync(binary, 0o755);
  }
  const manifestPath = join(root, MANIFEST_RELPATH);
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifestFor(root), null, 2)}\n`, "utf-8");
  return root;
}

afterEach(() => {
  while (tmpRoots.length > 0) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

describe("checkHelpers", () => {
  it("accepts a tree whose binaries match the manifest and sources", () => {
    expect(checkHelpers(fixtureRoot())).toEqual({ ok: true, problems: [] });
  });

  it("fails when the manifest is missing", () => {
    const root = fixtureRoot();
    rmSync(join(root, MANIFEST_RELPATH));
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain(MANIFEST_RELPATH);
  });

  it("accepts CRLF swift sources — a Windows checkout must verify the same tree", () => {
    // core.autocrlf rewrites .swift to CRLF on Windows; the manifest hash
    // normalizes line endings so prepack --check does not fail there.
    const root = fixtureRoot();
    const source = join(root, "scripts/isolated-session/swift/display/menu-ax.swift");
    writeFileSync(source, "// fixture scripts/isolated-session/swift/display/menu-ax.swift\r\n", "utf-8");
    expect(checkHelpers(root)).toEqual({ ok: true, problems: [] });
  });

  it("fails when a swift source changed after the helpers were built", () => {
    const root = fixtureRoot();
    const source = join(root, "scripts/isolated-session/swift/display/window-ops.swift");
    writeFileSync(source, "// edited after the build\n", "utf-8");
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("build:darwin-helpers");
  });

  it("fails when a committed binary is missing", () => {
    const root = fixtureRoot();
    rmSync(join(root, "vendor/darwin-menu-helpers/menu-ax"));
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("vendor/darwin-menu-helpers/menu-ax");
  });

  it("fails when a committed binary is not executable", () => {
    if (process.platform === "win32") return;
    const root = fixtureRoot();
    chmodSync(join(root, "vendor/darwin-input-helpers/input-mouse"), 0o644);
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("not executable");
  });

  it("fails when a binary no longer matches the manifest", () => {
    const root = fixtureRoot();
    writeFileSync(join(root, "vendor/darwin-window-ops/window-ops"), "tampered\n", "utf-8");
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("does not match");
  });

  it("fails on a stray file inside a vendor dir — it would ship in the tarball", () => {
    const root = fixtureRoot();
    writeFileSync(join(root, "vendor/darwin-input-helpers/notes.txt"), "hi\n", "utf-8");
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("notes.txt");
  });

  it("fails when the manifest lists a helper no group builds", () => {
    const root = fixtureRoot();
    const manifestPath = join(root, MANIFEST_RELPATH);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
      helpers: Record<string, unknown>;
    };
    manifest.helpers["vendor/darwin-input-helpers/ghost"] = manifest.helpers["vendor/darwin-input-helpers/input-mouse"];
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf-8");
    const result = checkHelpers(root);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("ghost");
  });

  it("the committed helpers in this checkout pass --check", () => {
    // The 0.7.0 tarball shipped without vendor/ because the helpers were
    // pack-time output on a non-darwin runner. They are committed now, so
    // the checkout itself must verify — on every CI platform.
    const result = checkHelpers(PACKAGE_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
