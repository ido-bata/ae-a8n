#!/usr/bin/env node
/**
 * Build and verify the prebuilt darwin helper binaries shipped in the npm
 * package (#542 window-ops, #552 input helpers, #580 menu-ax, #615).
 *
 * `window-ops` and `input-focus` are the pid-accurate Accessibility
 * vehicles (`AXUIElementCreateApplication(pid)`): the supervision probe
 * listing, the recovery press path, panel resize, and IME focus
 * readback all resolve them through `ensureDarwinWindowOpsHelpersDir()`.
 * The `input-*` helpers are the session input vehicles — including
 * `input-mouse to-pid`, the ADR-0010 pixel-press delivery — resolved
 * through `ensureDarwinInputHelpers()`. `menu-ax` is the compiled
 * menu-bar vehicle behind `DARWIN_MENU_VENDOR_DIR`.
 *
 * All resolvers compile from `scripts/isolated-session/*.swift`, which
 * the packaged tarball does not carry — so the compiled binaries are
 * committed under `vendor/` and `npm pack` ships them verbatim. That is
 * what makes the tarball byte-identical on every host: `prepack` runs
 * `--check`, never a rebuild, so an ubuntu CI pack, a macOS pack and a
 * Windows pack all contain the same helpers and produce the same shasum
 * the release evidence binds to (#615; the 0.7.0 recurrence was an
 * ubuntu pack silently shipping zero vendor files, #614).
 *
 * Modes:
 *
 *   --build   darwin only. Compile every helper as a universal
 *             arm64+x86_64 binary (`swiftc -O` + `lipo`, mode 0755),
 *             write `vendor/darwin-helpers.manifest.json` binding each
 *             binary to its source sha256, and fail on any other
 *             platform — there is no non-macOS compiler for these.
 *   --check   every platform. Verify the committed binaries exist,
 *             are executable, match the manifest, and that every swift
 *             source still hashes to what the manifest recorded. This
 *             is what `prepack` runs: a stale or missing helper fails
 *             the pack instead of shipping a silently degraded tarball.
 *
 * When `--check` fails after a `.swift` source changed, run
 * `npm run build:darwin-helpers` on macOS and commit the regenerated
 * `vendor/` output.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const MANIFEST_RELPATH = "vendor/darwin-helpers.manifest.json";
export const MANIFEST_SCHEMA_VERSION = 1;

/** Same names `DARWIN_HELPER_NAMES` hashes for the input compile cache. */
const INPUT_HELPER_NAMES = [
  "input-post",
  "input-clipboard",
  "input-source",
  "input-focus",
  "input-mouse",
  "input-drag",
];

/** Swift source subdirectory under `scripts/isolated-session/swift/`. */
const SWIFT_SUBDIR = {
  "window-ops": "display",
  "menu-ax": "display",
};

function swiftSubdir(name) {
  return SWIFT_SUBDIR[name] ?? "hid";
}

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
const TARGETS = ["arm64-apple-macosx13.0", "x86_64-apple-macosx13.0"];

/**
 * The canonical helper list: every `vendor/<dir>/<name>` the tarball must
 * carry, paired with the swift source it was compiled from. Exported so
 * `scripts/check/packed-package.js` and tests assert against the same list the
 * build produces instead of keeping a second copy that can drift.
 *
 * @returns {{ vendorPath: string, sourcePath: string }[]}
 */
export function vendoredHelpers() {
  const helpers = [];
  for (const group of GROUPS) {
    for (const name of group.sources) {
      helpers.push({
        vendorPath: `vendor/${group.dir}/${name}`,
        sourcePath: `scripts/isolated-session/swift/${swiftSubdir(name)}/${name}.swift`,
      });
    }
  }
  return helpers;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Source hashes normalize CRLF to LF before hashing: a Windows checkout
 * (core.autocrlf) rewrites `.swift` files to CRLF, and the manifest must
 * verify identically on every platform or `prepack --check` fails on
 * Windows for a tree that is byte-identical in git. Binaries are hashed
 * raw — git never converts them, so their bytes are already identical.
 */
function sha256SourceFile(path) {
  const content = readFileSync(path);
  const normalized = content.includes(0)
    ? content
    : Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
  return createHash("sha256").update(normalized).digest("hex");
}

/**
 * Compute the manifest content for the helpers currently on disk: each
 * entry binds the binary's sha256 to the sha256 of the swift source it
 * must have been compiled from. `--build` writes this after compiling;
 * tests use it to fabricate fixture manifests.
 *
 * @param {string} root repository root to read `vendor/` and `scripts/` from
 * @returns {object} manifest document
 */
export function manifestFor(root) {
  /** @type {Record<string, { source: string, sourceSha256: string, binarySha256: string }>} */
  const helpers = {};
  for (const helper of vendoredHelpers()) {
    helpers[helper.vendorPath] = {
      source: helper.sourcePath,
      sourceSha256: sha256SourceFile(join(root, helper.sourcePath)),
      binarySha256: sha256File(join(root, helper.vendorPath)),
    };
  }
  return { schemaVersion: MANIFEST_SCHEMA_VERSION, helpers };
}

/**
 * Verify the committed helpers against their sources and manifest.
 * Runs on every platform — it is pure file hashing, no swiftc required.
 *
 * @param {string} [root] repository root (defaults to this script's repo)
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkHelpers(root = repoRoot) {
  /** @type {string[]} */
  const problems = [];
  const manifestPath = join(root, MANIFEST_RELPATH);

  /** @type {any} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (error) {
    return {
      ok: false,
      problems: [
        `${MANIFEST_RELPATH} is missing or unreadable (${error.message}). ` +
          "The helpers are committed release artifacts (#615): restore them, " +
          "or run `npm run build:darwin-helpers` on macOS and commit the result.",
      ],
    };
  }
  if (manifest?.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    problems.push(
      `${MANIFEST_RELPATH} has schemaVersion ${JSON.stringify(manifest?.schemaVersion)}, expected ${MANIFEST_SCHEMA_VERSION}`,
    );
  }
  const recorded = manifest?.helpers;
  if (typeof recorded !== "object" || recorded === null) {
    problems.push(`${MANIFEST_RELPATH} has no "helpers" map`);
    return { ok: false, problems };
  }

  const expected = vendoredHelpers();
  const expectedPaths = new Set(expected.map((helper) => helper.vendorPath));
  for (const key of Object.keys(recorded)) {
    if (!expectedPaths.has(key)) {
      problems.push(
        `${MANIFEST_RELPATH} lists ${key}, which no vendor group builds — ` +
          "remove the stale entry or the helper",
      );
    }
  }

  for (const helper of expected) {
    const entry = recorded[helper.vendorPath];
    if (entry === undefined) {
      problems.push(`${helper.vendorPath}: no manifest entry`);
      continue;
    }

    const sourceAbs = join(root, helper.sourcePath);
    if (!existsSync(sourceAbs)) {
      problems.push(`${helper.sourcePath}: source file is missing`);
    } else if (sha256SourceFile(sourceAbs) !== entry.sourceSha256) {
      problems.push(
        `${helper.sourcePath} changed since the helpers were built — ` +
          "run `npm run build:darwin-helpers` on macOS and commit vendor/",
      );
    }

    const binaryAbs = join(root, helper.vendorPath);
    if (!existsSync(binaryAbs)) {
      problems.push(
        `${helper.vendorPath} is missing — the helpers are committed ` +
          "release artifacts, not pack-time build output (#615)",
      );
      continue;
    }
    const info = statSync(binaryAbs);
    if (info.size === 0) {
      problems.push(`${helper.vendorPath} is empty`);
    }
    // Windows has no exec bit; the resolvers only require X_OK on darwin.
    if (process.platform !== "win32" && (info.mode & 0o111) === 0) {
      problems.push(`${helper.vendorPath} is not executable`);
    }
    if (sha256File(binaryAbs) !== entry.binarySha256) {
      problems.push(
        `${helper.vendorPath} does not match ${MANIFEST_RELPATH} — ` +
          "rebuild on macOS or restore the committed binary",
      );
    }
  }

  // `files` ships each vendor dir verbatim, so a stray file would change
  // the tarball without changing any manifest entry.
  const dirs = [...new Set(expected.map((helper) => dirname(helper.vendorPath)))];
  for (const dir of dirs) {
    const abs = join(root, dir);
    /** @type {string[]} */
    let names;
    try {
      names = readdirSync(abs);
    } catch {
      problems.push(`${dir}: directory is missing`);
      continue;
    }
    const allowed = new Set(
      expected
        .filter((helper) => dirname(helper.vendorPath) === dir)
        .map((helper) => basename(helper.vendorPath)),
    );
    for (const name of names) {
      if (name.startsWith(".")) continue;
      if (!allowed.has(name)) {
        problems.push(
          `${dir}/${name} is not a manifest helper — vendor dirs ship ` +
            "verbatim in the tarball, so remove it or manifest it",
        );
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

/**
 * Compile every helper as a universal binary and rewrite the manifest.
 * darwin-only by necessity: the sources are Swift and the toolchain is
 * Xcode's `swiftc`/`lipo`.
 *
 * @param {string} [root] repository root to build into
 */
export function buildHelpers(root = repoRoot) {
  if (process.platform !== "darwin") {
    throw new Error(
      "build-darwin-window-ops: --build requires macOS (swiftc + lipo); " +
        "run `npm run build:darwin-helpers` on a Mac and commit vendor/",
    );
  }
  const localSrcDir = join(root, "scripts", "isolated-session");
  const staging = mkdtempSync(join(tmpdir(), "ae-a8n-darwin-helpers-build-"));

  try {
    for (const group of GROUPS) {
      const outDir = join(root, "vendor", group.dir);
      rmSync(outDir, { recursive: true, force: true });
      mkdirSync(outDir, { recursive: true });
      for (const name of group.sources) {
        const slices = [];
        for (const target of TARGETS) {
          const out = join(staging, `${group.dir}-${name}-${target}`);
          execFileSync(
            "swiftc",
            ["-O", "-target", target, join(localSrcDir, "swift", swiftSubdir(name), `${name}.swift`), "-o", out],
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

  const manifest = manifestFor(root);
  mkdirSync(dirname(join(root, MANIFEST_RELPATH)), { recursive: true });
  writeFileSync(join(root, MANIFEST_RELPATH), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  console.log(`wrote ${MANIFEST_RELPATH}`);
}

function usage() {
  console.error(
    "usage: node scripts/prebuild-darwin.mjs --check | --build\n" +
      "  --check  verify the committed helpers match their sources (all platforms; prepack)",
  );
  process.exit(2);
}

function main(argv) {
  const mode = argv[2];
  if (mode === "--check") {
    const result = checkHelpers();
    if (!result.ok) {
      for (const problem of result.problems) console.error(`::error::${problem}`);
      process.exit(1);
    }
    console.log("darwin helper binaries are present, executable and match their sources");
    return;
  }
  if (mode === "--build") {
    try {
      buildHelpers();
    } catch (error) {
      console.error(`::error::${error.message}`);
      process.exit(1);
    }
    return;
  }
  usage();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv);
}
