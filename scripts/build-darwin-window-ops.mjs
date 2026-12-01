#!/usr/bin/env node
/**
 * Build the prebuilt darwin window-ops helpers shipped in the npm
 * package (#542).
 *
 * `window-ops` and `input-focus` are the pid-accurate Accessibility
 * vehicles (`AXUIElementCreateApplication(pid)`): the supervision probe
 * listing, the recovery press path, panel resize, and IME focus
 * readback all resolve them through `ensureDarwinWindowOpsHelpersDir()`.
 * That resolver compiles from `scripts/isolated-session/*.swift`, which
 * the packaged tarball does not carry — so without this step a consumer
 * install silently loses every pid-accurate path and falls back to the
 * bundle-confused AppleScript listing (#330 shape, measured on RC
 * attempt-10).
 *
 * Output: `vendor/darwin-window-ops/{window-ops,input-focus}` — universal
 * arm64+x86_64 binaries compiled from the same sources the compile
 * cache uses, `lipo`-merged, mode 0755. `vendor/` is gitignored build
 * output; `prepack` regenerates it so `npm pack`/`npm publish` always
 * ships binaries matching the packed sources.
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
const outDir = join(repoRoot, "vendor", "darwin-window-ops");

/** Same sources `DARWIN_WINDOW_OPS_SOURCES` hashes for the compile cache. */
const SOURCES = ["window-ops", "input-focus"];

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

mkdirSync(outDir, { recursive: true });
const staging = mkdtempSync(join(tmpdir(), "ae-a8n-window-ops-build-"));

try {
  for (const name of SOURCES) {
    const slices = [];
    for (const [arch, target] of TARGETS) {
      const out = join(staging, `${name}-${arch}`);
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
} finally {
  rmSync(staging, { recursive: true, force: true });
}
