#!/usr/bin/env node
/**
 * Build the prebuilt darwin helper binaries shipped in the npm package
 * (#542 window-ops, #552 input helpers).
 *
 * `window-ops` and `input-focus` are the pid-accurate Accessibility
 * vehicles (`AXUIElementCreateApplication(pid)`): the supervision probe
 * listing, the recovery press path, panel resize, and IME focus
 * readback all resolve them through `ensureDarwinWindowOpsHelpersDir()`.
 * The `input-*` helpers are the session input vehicles — including
 * `input-mouse to-pid`, the ADR-0010 pixel-press delivery — resolved
 * through `ensureDarwinInputHelpers()`.
 *
 * Both resolvers compile from `scripts/isolated-session/*.swift`, which
 * the packaged tarball does not carry — so without this step a consumer
 * install silently loses every pid-accurate and input path (the #330
 * bundle-confused shape measured on RC attempt-10, and `clickAtPid`
 * reporting helpers-unavailable on #552).
 *
 * Output: `vendor/darwin-window-ops/{window-ops,input-focus}`,
 * `vendor/darwin-input-helpers/{input-post,input-clipboard,input-source,
 * input-focus,input-mouse,input-drag}`, and
 * `vendor/darwin-menu-helpers/menu-ax` (#580) — universal arm64+x86_64
 * binaries compiled from the same sources the compile caches use,
 * `lipo`-merged, mode 0755. `vendor/` is gitignored build output;
 * `prepack` regenerates it so `npm pack`/`npm publish` always ships
 * binaries matching the packed sources.
 *
 * Non-darwin hosts cannot produce these binaries: the script warns and
 * exits 0 so cross-platform packing is not blocked — a tarball built
 * off-macOS simply keeps the old helper-less behaviour for darwin
 * consumers, which is the pre-#542 status quo, never a regression.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(repoRoot, "scripts", "isolated-session");

/** Same names `DARWIN_HELPER_NAMES` hashes for the input compile cache. */
const INPUT_HELPER_NAMES = [
  "input-post",
  "input-clipboard",
  "input-source",
  "input-focus",
  "input-mouse",
  "input-drag",
];

/** Vendor groups: output dir name → swift sources, in build order. */
const GROUPS = [
  {
    // Same sources `DARWIN_WINDOW_OPS_SOURCES` hashes for its compile cache.
    dir: "darwin-window-ops",
    sources: ["window-ops", "input-focus"],
  },
  {
    // Same names `DARWIN_HELPER_NAMES` hashes for the input compile cache.
    dir: "darwin-input-helpers",
    sources: INPUT_HELPER_NAMES,
  },
  {
    // #580: the compiled menu-bar vehicle — the osascript System Events
    // walk is minutes-scale on AE's ~1200-item tree.
    dir: "darwin-menu-helpers",
    sources: ["menu-ax"],
  },
];

// Floor matches the oldest macOS the supported AE generations run on;
// the helpers use only AppKit/ApplicationServices/Foundation APIs that
// predate it by years.
const TARGETS = [
  ["arm64", "arm64-apple-macosx13.0"],
  ["x86_64", "x86_64-apple-macosx13.0"],
];

if (process.platform !== "darwin") {
  console.warn(
    "build-darwin-window-ops: not darwin — skipping prebuilt helpers " +
      "(darwin consumers of this tarball get the helper-less fallback)",
  );
  process.exit(0);
}

const staging = mkdtempSync(join(tmpdir(), "ae-a8n-darwin-helpers-build-"));

try {
  for (const group of GROUPS) {
    const outDir = join(repoRoot, "vendor", group.dir);
    mkdirSync(outDir, { recursive: true });
    for (const name of group.sources) {
      const slices = [];
      for (const [arch, target] of TARGETS) {
        const out = join(staging, `${group.dir}-${name}-${arch}`);
        execFileSync(
          "swiftc",
          ["-O", "-target", target, join(srcDir, `${name}.swift`), "-o", out],
          { stdio: "inherit" },
        );
        slices.push(out);
      }
      const universal = join(outDir, name);
      execFileSync("lipo", ["-create", "-output", universal, ...slices], {
        stdio: "inherit",
      });
      chmodSync(universal, 0o755);
      console.log(`built ${universal}`);
    }
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
