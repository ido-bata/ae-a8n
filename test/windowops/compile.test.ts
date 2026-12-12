/**
 * Packaged-helper resolution tests (#542).
 *
 * `ensureDarwinWindowOpsHelpersDir()` has two vehicles: compile-on-demand
 * from `scripts/isolated-session/*.swift` (repo checkouts) and the
 * prebuilt `vendor/darwin-window-ops/` binaries `npm pack` ships
 * (consumers). These tests pin the *finder* half — which directory each
 * resolver claims — at `automated test` level. They never compile or
 * execute a helper.
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  DARWIN_WINDOW_OPS_SOURCES,
  DARWIN_WINDOW_OPS_VENDOR_DIR,
  findDarwinWindowOpsSources,
  findPackagedDarwinWindowOpsHelpersDir,
} from "../../src/platform/darwin/vendor/windowops-assets.js";

function tempTree(): string {
  return mkdtempSync(join(tmpdir(), "a8n-window-ops-helpers-"));
}

function writeVendor(root: string, executable: boolean): string {
  const dir = join(root, DARWIN_WINDOW_OPS_VENDOR_DIR);
  mkdirSync(dir, { recursive: true });
  for (const name of DARWIN_WINDOW_OPS_SOURCES) {
    const binary = join(dir, name);
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    if (executable) {
      chmodSync(binary, 0o755);
    } else {
      chmodSync(binary, 0o644);
    }
  }
  return dir;
}

describe("findPackagedDarwinWindowOpsHelpersDir", () => {
  it("finds the vendor dir when both helpers are executable", () => {
    const root = tempTree();
    // The vendor dir sits at the package root, several levels up from
    // the compiled module location.
    const pkgRoot = join(root, "node_modules", "@ido-bata", "ae-a8n");
    const vendorDir = join(pkgRoot, DARWIN_WINDOW_OPS_VENDOR_DIR);
    mkdirSync(vendorDir, { recursive: true });
    for (const name of DARWIN_WINDOW_OPS_SOURCES) {
      const binary = join(vendorDir, name);
      writeFileSync(binary, "#!/bin/sh\nexit 0\n");
      chmodSync(binary, 0o755);
    }
    const nested = join(pkgRoot, "dist", "platform", "darwin");
    mkdirSync(nested, { recursive: true });
    expect(findPackagedDarwinWindowOpsHelpersDir(nested)).toBe(vendorDir);
  });

  // Windows has no executable bit — X_OK degrades to an existence check
  // there, so the non-executable rejection is only meaningful on posix.
  it.skipIf(process.platform === "win32")(
    "rejects a vendor dir whose helpers are not executable",
    () => {
      const root = tempTree();
      writeVendor(root, false);
      expect(findPackagedDarwinWindowOpsHelpersDir(root)).toBeNull();
    },
  );

  it("rejects a vendor dir missing one helper", () => {
    const root = tempTree();
    const dir = join(root, DARWIN_WINDOW_OPS_VENDOR_DIR);
    mkdirSync(dir, { recursive: true });
    const only = join(dir, DARWIN_WINDOW_OPS_SOURCES[0]);
    writeFileSync(only, "x");
    chmodSync(only, 0o755);
    expect(findPackagedDarwinWindowOpsHelpersDir(root)).toBeNull();
  });

  it("returns null when no ancestor carries the vendor dir", () => {
    expect(findPackagedDarwinWindowOpsHelpersDir(tempTree())).toBeNull();
  });
});

describe("findDarwinWindowOpsSources", () => {
  it("finds scripts/isolated-session sources from a nested start dir", () => {
    const root = tempTree();
    const srcDir = join(root, "scripts", "isolated-session", "swift");
    mkdirSync(join(srcDir, "display"), { recursive: true });
    mkdirSync(join(srcDir, "hid"), { recursive: true });
    writeFileSync(join(srcDir, "display", "window-ops.swift"), "// src\n");
    writeFileSync(join(srcDir, "hid", "input-focus.swift"), "// src\n");
    const nested = join(root, "dist", "platform", "darwin");
    mkdirSync(nested, { recursive: true });
    expect(findDarwinWindowOpsSources(nested)).toBe(srcDir);
  });

  it("returns null without the source pair", () => {
    expect(findDarwinWindowOpsSources(tempTree())).toBeNull();
  });
});
