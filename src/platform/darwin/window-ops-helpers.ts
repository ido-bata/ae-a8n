/**
 * Compile-on-demand resolution for the darwin `window-ops` helper
 * (#330 press path).
 *
 * `window-ops` is the pid-accurate Accessibility vehicle: it binds
 * `AXUIElementCreateApplication(pid)`, so its window enumeration can
 * never return another same-bundle-id instance's windows the way
 * System Events' `windows of process` does. The recovery press path
 * prefers it over the AppleScript press whenever the caller can name
 * the window's frame.
 *
 * This module is a leaf: it knows nothing about sessions, drivers or
 * the API layer, so both `src/api/window-ops.ts` (public surface ops)
 * and `src/driver/gui-recovery.ts` (recovery presses) can share the
 * one compile cache.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The swift sources `window-ops` is built from, in hash order. */
export const DARWIN_WINDOW_OPS_SOURCES = [
  "window-ops",
  "input-focus",
] as const;

/**
 * Walk up from this module looking for the repo's
 * `scripts/isolated-session/window-ops.swift` + `input-focus.swift`
 * sources. Works from both `src/` (vitest) and `dist/` (compiled)
 * layouts. Returns null when the sources are not shipped — the
 * installed npm package does not carry `scripts/`, so a packaged
 * consumer gets `unavailable`, never a guessed path.
 */
export function findDarwinWindowOpsSources(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, "scripts", "isolated-session");
    if (
      existsSync(join(candidate, "window-ops.swift")) &&
      existsSync(join(candidate, "input-focus.swift"))
    ) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Compile the darwin window-ops helpers into a content-keyed cache
 * under the OS temp dir and return the binary directory — or null when
 * the sources are absent or `swiftc` fails. Compilation is a one-time,
 * local, side-effect-bounded step (`swiftc -O`, the same invocation
 * the helper headers document); the binaries are Mach-O executables
 * run inside the target session via `runInSession`. This is the *only*
 * place helpers are built; consumers never compile.
 */
export function ensureDarwinWindowOpsHelpersDir(): string | null {
  const srcDir = findDarwinWindowOpsSources();
  if (srcDir === null) {
    return null;
  }
  try {
    const hash = createHash("sha256");
    for (const name of DARWIN_WINDOW_OPS_SOURCES) {
      hash.update(name);
      hash.update("\0");
      hash.update(readFileSync(join(srcDir, `${name}.swift`)));
    }
    const outDir = join(
      tmpdir(),
      `ae-a8n-window-ops-helpers-${hash.digest("hex").slice(0, 16)}`,
    );
    const complete = DARWIN_WINDOW_OPS_SOURCES.every((name) =>
      existsSync(join(outDir, name)),
    );
    if (complete) {
      return outDir;
    }
    mkdirSync(outDir, { recursive: true });
    for (const name of DARWIN_WINDOW_OPS_SOURCES) {
      execFileSync("swiftc", ["-O", join(srcDir, `${name}.swift`), "-o", join(outDir, name)], {
        stdio: "pipe",
      });
    }
    return outDir;
  } catch {
    // No swiftc, no sources readable, compile failure — all mean the
    // helpers are unavailable, which callers report honestly.
    return null;
  }
}
