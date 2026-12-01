/**
 * Darwin input-helper resolution: compile the `input-*.swift` sources in
 * `scripts/isolated-session/` into a content-keyed cache and return the
 * binary directory — or null when the sources are absent or `swiftc`
 * fails. Moved here from `src/api/input.ts` so the driver layer
 * (`gui-recovery.ts`, ADR-0010 pixel press) can resolve the same helpers
 * without importing the api layer; `src/api/input.ts` re-exports this.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DARWIN_HELPER_NAMES = [
  "input-post",
  "input-clipboard",
  "input-source",
  "input-focus",
  "input-mouse",
  "input-drag",
] as const;

/**
 * Walk up from this module looking for the repo's
 * `scripts/isolated-session/input-*.swift` sources. Works from both
 * `src/platform/darwin/` and `dist/platform/darwin/` because both sit
 * under the package root. Returns null when the sources are not shipped —
 * the installed npm package does not carry `scripts/`, so a packaged
 * consumer gets `unavailable`, never a guessed path.
 */
function findDarwinHelperSources(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, "scripts", "isolated-session");
    if (
      existsSync(join(candidate, "input-post.swift")) &&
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
 * Compile the darwin input helpers into a content-keyed cache under the
 * OS temp dir and return the binary directory — or null when the sources
 * are absent or `swiftc` fails. Compilation is a one-time, local,
 * side-effect-bounded step (`swiftc -O`, the same invocation the helper
 * headers document); the binaries are Mach-O executables run inside the
 * target session via `runInSession`.
 */
export function ensureDarwinInputHelpers(): string | null {
  const srcDir = findDarwinHelperSources();
  if (srcDir === null) {
    return null;
  }
  try {
    const hash = createHash("sha256");
    for (const name of DARWIN_HELPER_NAMES) {
      hash.update(name);
      hash.update("\0");
      hash.update(readFileSync(join(srcDir, `${name}.swift`)));
    }
    const outDir = join(
      tmpdir(),
      `ae-a8n-input-helpers-${hash.digest("hex").slice(0, 16)}`,
    );
    const complete = DARWIN_HELPER_NAMES.every((name) =>
      existsSync(join(outDir, name)),
    );
    if (complete) {
      return outDir;
    }
    mkdirSync(outDir, { recursive: true });
    for (const name of DARWIN_HELPER_NAMES) {
      execFileSync("swiftc", ["-O", join(srcDir, `${name}.swift`), "-o", join(outDir, name)], {
        stdio: "pipe",
      });
    }
    return outDir;
  } catch {
    // No swiftc, no sources readable, compile failure — all mean the
    // helpers are unavailable, which the ops report honestly.
    return null;
  }
}
