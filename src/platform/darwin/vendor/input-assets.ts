/**
 * Darwin input-helper resolution: compile the `input-*.swift` sources in
 * `scripts/isolated-session/` into a content-keyed cache and return the
 * binary directory — or null when the sources are absent or `swiftc`
 * fails. Moved here from `src/api/scene/input.ts` so the driver layer
 * (`gui-recovery.ts`, ADR-0010 pixel press) can resolve the same helpers
 * without importing the api layer; `src/api/scene/input.ts` re-exports this.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { accessSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DARWIN_HELPER_NAMES = [
  "input-post",
  "input-clipboard",
  "input-source",
  "input-focus",
  "input-mouse",
  "input-drag",
] as const;

/**
 * Walk up from this module looking for the repo's
 * `scripts/isolated-session/swift/hid/input-*.swift` sources. Works from both
 * `src/platform/darwin/` and `dist/platform/darwin/` because both sit
 * under the package root. Returns null when the sources are not shipped —
 * the installed npm package does not carry `scripts/`, so a packaged
 * consumer gets `unavailable`, never a guessed path.
 */
function findDarwinHelperSources(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, "scripts", "isolated-session", "swift", "hid");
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

/** The vendored helper directory `scripts/prebuild-darwin.mjs` emits. */
export const DARWIN_INPUT_VENDOR_DIR = "vendor/darwin-input-helpers";

/**
 * Walk up from `startDir` looking for the prebuilt helpers
 * `vendor/darwin-input-helpers/<name>` that `npm pack` ships (#552).
 * The packaged tarball carries no `scripts/` sources and a consumer
 * cannot be assumed to have `swiftc`, so the compiled binaries are the
 * only vehicle that reaches them — including `input-mouse to-pid`, the
 * ADR-0010 pixel press. Every entry must exist and be executable — a
 * partial or non-executable vendor tree is treated as absent, never
 * half-trusted.
 */
export function findPackagedDarwinInputHelpersDir(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, DARWIN_INPUT_VENDOR_DIR);
    const usable = DARWIN_HELPER_NAMES.every((name) => {
      const binary = join(candidate, name);
      try {
        accessSync(binary, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (usable) {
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
    // No sources to compile — the packaged tarball case (#552): the
    // prebuilt helpers `npm pack` vendors are the only vehicle left.
    return findPackagedDarwinInputHelpersDir();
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
