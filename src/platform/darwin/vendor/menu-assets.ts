/**
 * Darwin menu-helper resolution (#580): compile
 * `scripts/isolated-session/swift/display/menu-ax.swift` into a content-keyed cache
 * and return the binary path — or null when the source is absent or
 * `swiftc` fails. Same contract as `input-helpers.ts`: the packaged
 * tarball carries no `scripts/`, so `npm pack` vendors the compiled
 * binary under `vendor/darwin-menu-helpers/` and this resolver falls
 * back to it.
 *
 * The osascript System Events walk this replaces measured ~36 s for
 * Finder's ~300-item menu tree and minutes for AE's ~1200 — unusable
 * for per-item find/checkState/invoke. `menu-ax` does the same AX
 * reads in-process: ~0.4 s for the same tree, emitting the identical
 * `MB|`/`I|` line protocol `parse.ts` already consumes.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { accessSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DARWIN_MENU_HELPER_NAME = "menu-ax";

/** The vendored helper directory `scripts/prebuild-darwin.mjs` emits. */
export const DARWIN_MENU_VENDOR_DIR = "vendor/darwin-menu-helpers";

/**
 * Walk up from this module looking for the repo's
 * `scripts/isolated-session/swift/display/menu-ax.swift` source. Works from both
 * `src/platform/darwin/` and `dist/platform/darwin/`. Returns null when
 * the source is not shipped — the installed npm package does not carry
 * `scripts/`.
 */
function findDarwinMenuHelperSource(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, "scripts", "isolated-session", "swift", "display", "menu-ax.swift");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Walk up from `startDir` looking for the prebuilt helper
 * `vendor/darwin-menu-helpers/menu-ax` that `npm pack` ships. A
 * missing or non-executable binary is treated as absent, never
 * half-trusted.
 */
export function findPackagedDarwinMenuHelper(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i += 1) {
    const binary = join(dir, DARWIN_MENU_VENDOR_DIR, DARWIN_MENU_HELPER_NAME);
    try {
      accessSync(binary, constants.X_OK);
      return binary;
    } catch {
      // keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Compile `menu-ax.swift` into a content-keyed cache under the OS temp
 * dir and return the binary path — or null when the source is absent,
 * the platform is not darwin, or `swiftc` fails. Callers fall back to
 * the osascript vehicle in that case.
 */
export function ensureDarwinMenuHelper(): string | null {
  const source = findDarwinMenuHelperSource();
  if (source === null) {
    return findPackagedDarwinMenuHelper();
  }
  try {
    const hash = createHash("sha256");
    hash.update(DARWIN_MENU_HELPER_NAME);
    hash.update("\0");
    hash.update(readFileSync(source));
    const outDir = join(
      tmpdir(),
      `ae-a8n-menu-helpers-${hash.digest("hex").slice(0, 16)}`,
    );
    const binary = join(outDir, DARWIN_MENU_HELPER_NAME);
    if (existsSync(binary)) {
      return binary;
    }
    mkdirSync(outDir, { recursive: true });
    execFileSync(
      "swiftc",
      ["-O", source, "-o", binary],
      { stdio: "pipe" },
    );
    return binary;
  } catch {
    // No swiftc, unreadable source, compile failure — all mean the
    // helper is unavailable and the osascript vehicle must be used.
    return null;
  }
}

let cachedMenuAxPath: string | null | undefined;

/**
 * Resolve the `menu-ax` helper path for a `MacMenuSurface`: an explicit
 * request wins (`null` forces the osascript vehicle), absent
 * auto-resolves via `ensureDarwinMenuHelper` — memoized, since the
 * content-keyed compile cache makes repeat calls cheap.
 */
export function resolveMenuAxHelperPath(
  requested?: string | null,
): string | null {
  if (requested !== undefined) {
    return requested;
  }
  if (cachedMenuAxPath === undefined) {
    cachedMenuAxPath = ensureDarwinMenuHelper();
  }
  return cachedMenuAxPath;
}
