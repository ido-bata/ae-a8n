import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("restricts lossless snapshot registration to the measured Gaussian Blur reference", () => {
  const base = "docs/evidence/realhost-2026-12-02/ae-test-consumer-rc/baseline-real-gaussian-blur";
  const { exceptions } = JSON.parse(readFileSync(".config/media-exceptions.json", "utf8")) as {
    exceptions: { path: string; reason: string }[];
  };
  expect(exceptions).toEqual([{ path: `${base}.png`, reason: expect.stringContaining("toMatchSnapshot") }]);
  expect(createHash("sha256").update(readFileSync(`${base}.png`)).digest("hex"))
    .toBe(readFileSync(`${base}.sha256`, "utf8").trim());
});

it("preserves captured bytes and resolves the archived quit-step session", () => {
  const { files } = JSON.parse(readFileSync("docs/evidence/attestation.json", "utf8")) as {
    files: Record<string, string>;
  };
  const { files: originals } = loadOriginals();
  const originalPaths = new Set(originals.map(entry => entry.path));
  const root = "docs/evidence/release-0-7-0-rc-r5";
  const captures = Object.keys(files).filter(path => path.endsWith(".png")).sort();
  expect(captures).toHaveLength(166);
  const session = Object.keys(files).filter(path => path.startsWith(`${root}/sessions/quit-steps/`));
  expect(session).toContain(`${root}/sessions/quit-steps/trace.jsonl`);
  // Only files still tracked in the current tree are hashed here; the
  // history-only originals are verified through .config/media-originals.json.
  // Hash the committed blob, not the working-tree bytes: attestation records
  // repository content and a CRLF checkout must not change it.
  for (const path of [...captures.filter(path => !originalPaths.has(path)), ...session]) {
    const blob = execFileSync("git", ["show", `:${path}`], { maxBuffer: 64 * 1024 * 1024 });
    expect(createHash("sha256").update(blob).digest("hex"), path).toBe(files[path]);
  }
  const metrics = readFileSync(`${root}/acceptance-metrics.json`, "utf8");
  expect(metrics).toContain(`${root}/sessions/quit-steps/trace.jsonl`);
  expect(metrics).not.toContain(`${root}/sessions/diag-quit2/`);
}, 30_000);

type MediaOriginal = {
  path: string;
  blob: string;
  size: number;
  sha256: string;
  category?: string;
  run?: string;
  references?: string[];
};

function loadOriginals(): { version: number; commit: string; files: MediaOriginal[] } {
  return JSON.parse(readFileSync(".config/media-originals.json", "utf8")) as {
    version: number; commit: string; files: MediaOriginal[];
  };
}

it("pins every history-only original to its commit, blob and content hash", () => {
  const { version, commit, files } = loadOriginals();
  const { files: attested } = JSON.parse(readFileSync("docs/evidence/attestation.json", "utf8")) as {
    files: Record<string, string>;
  };
  expect(version).toBe(1);
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  expect(files).toHaveLength(165);
  const paths = new Set<string>();
  for (const entry of files) {
    expect(entry.path).toMatch(/^docs\/evidence\/.+\.(png|jpe?g|gif|webp|mov|mp4)$/);
    expect(entry.blob).toMatch(/^[0-9a-f]{40}$/);
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isSafeInteger(entry.size) && entry.size > 0).toBe(true);
    expect(paths.has(entry.path)).toBe(false);
    paths.add(entry.path);
    // The attestation keeps the byte hash of the same original; the two
    // records must never disagree about what the evidence was.
    expect(attested[entry.path], entry.path).toBe(entry.sha256);
  }
  // Tracked-tree references resolve through this index, not a current file.
  const tracked = execFileSync("git", ["ls-files", "--", "docs/evidence"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  for (const entry of files) {
    expect(tracked.split("\n"), entry.path).not.toContain(entry.path);
  }
}, 60_000);

const originals = loadOriginals();
const historyPresent = (() => {
  try {
    execFileSync("git", ["rev-parse", "--verify", `${originals.commit}^{commit}`], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
})();

// A shallow clone, an offline checkout or a missing object leaves the
// originals explicitly unverified — never silently treated as present.
it.skipIf(!historyPresent)("restores every original blob identity from the pinned commit", () => {
  const listing = execFileSync("git", ["ls-tree", "-r", originals.commit], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const blobs = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const match = /^[0-9]+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (match) blobs.set(match[2]!, match[1]!);
  }
  for (const entry of originals.files) {
    expect(blobs.get(entry.path), entry.path).toBe(entry.blob);
  }
});
