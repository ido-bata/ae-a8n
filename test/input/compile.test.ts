/**
 * Packaged-helper resolution tests (#552).
 *
 * `ensureDarwinInputHelpers()` has two vehicles: compile-on-demand from
 * `scripts/isolated-session/input-*.swift` (repo checkouts) and the
 * prebuilt `vendor/darwin-input-helpers/` binaries `npm pack` ships
 * (consumers — the ADR-0010 pixel press's `input-mouse to-pid` vehicle).
 * These tests pin the *finder* half — which directory each resolver
 * claims — at `automated test` level. They never compile or execute a
 * helper.
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  DARWIN_HELPER_NAMES,
  DARWIN_INPUT_VENDOR_DIR,
  findPackagedDarwinInputHelpersDir,
} from "../../src/platform/darwin/vendor/input-assets.js";

function tempTree(): string {
  return mkdtempSync(join(tmpdir(), "a8n-input-helpers-"));
}

function writeVendor(
  root: string,
  executable: boolean,
  names: readonly string[] = DARWIN_HELPER_NAMES,
): string {
  const dir = join(root, DARWIN_INPUT_VENDOR_DIR);
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const binary = join(dir, name);
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, executable ? 0o755 : 0o644);
  }
  return dir;
}

describe("findPackagedDarwinInputHelpersDir", () => {
  it("finds the vendor dir when every helper is executable", () => {
    const root = tempTree();
    // The vendor dir sits at the package root, several levels up from
    // the compiled module location.
    const pkgRoot = join(root, "node_modules", "@ido-bata", "ae-a8n");
    const vendorDir = join(pkgRoot, DARWIN_INPUT_VENDOR_DIR);
    mkdirSync(vendorDir, { recursive: true });
    for (const name of DARWIN_HELPER_NAMES) {
      const binary = join(vendorDir, name);
      writeFileSync(binary, "#!/bin/sh\nexit 0\n");
      chmodSync(binary, 0o755);
    }
    const nested = join(pkgRoot, "dist", "platform", "darwin");
    mkdirSync(nested, { recursive: true });
    expect(findPackagedDarwinInputHelpersDir(nested)).toBe(vendorDir);
  });

  // Windows has no executable bit — X_OK degrades to an existence check
  // there, so the non-executable rejection is only meaningful on posix.
  it.skipIf(process.platform === "win32")(
    "rejects a vendor dir whose helpers are not executable",
    () => {
      const root = tempTree();
      writeVendor(root, false);
      expect(findPackagedDarwinInputHelpersDir(root)).toBeNull();
    },
  );

  it("rejects a vendor dir missing one helper", () => {
    const root = tempTree();
    writeVendor(root, true, DARWIN_HELPER_NAMES.slice(1));
    expect(findPackagedDarwinInputHelpersDir(root)).toBeNull();
  });

  it("returns null when no ancestor carries the vendor dir", () => {
    expect(findPackagedDarwinInputHelpersDir(tempTree())).toBeNull();
  });
});
