/**
 * Managed install/verify/uninstall of the A8NReceiver bundle (#754,
 * #729 conditions): the script is exercised against temp target roots
 * with hand-built bundle+manifest fixtures — no real AE, no real
 * MediaCore placement.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "receiver",
  "install.sh",
);

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "a8n-install-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** A fake build output: bundle binary + artifact manifest. */
function makeBuild(tag: string): { dir: string; sha: string } {
  const dir = tmp();
  const binary = `fake-receiver-binary-${tag}`;
  const sha = sha256(binary);
  const binDir = join(dir, "A8NReceiver.plugin", "Contents", "MacOS");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "A8NReceiver"), binary);
  writeFileSync(
    join(dir, "A8NReceiver.artifact.json"),
    JSON.stringify({
      v: 1,
      name: "A8NReceiver",
      os: "darwin",
      arch: process.arch,
      pluginVersion: "0.8.0",
      buildId: tag,
      protocol: 1,
      executableSha256: sha,
      builtAt: Date.now(),
    }),
  );
  return { dir, sha };
}

function run(
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("sh", [SCRIPT, ...args], {
    encoding: "utf-8",
    env: { ...process.env, A8N_INSTALL_SKIP_AE_CHECK: "1", ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

const bundleBin = (root: string) =>
  join(root, "A8NReceiver.plugin", "Contents", "MacOS", "A8NReceiver");

// install.sh is a POSIX sh managed installer for the macOS MediaCore
// placement (#729) — no Windows equivalent exists to exercise.
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("receiver install.sh (#754)", () => {
  it("installs, verifies, updates with retention, and uninstalls", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");

    // install
    let r = run(["install", b1.dir, "--target-root", target]);
    expect(r.status).toBe(0);
    expect(existsSync(bundleBin(target))).toBe(true);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(true);
    expect(sha256(readFileSync(bundleBin(target)))).toBe(b1.sha);

    // verify
    r = run(["verify", "--target-root", target]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK");

    // reinstall same artifact: no retained copy, still ours
    r = run(["install", b1.dir, "--target-root", target]);
    expect(r.status).toBe(0);
    expect(readdirSync(target).filter((f) => f.startsWith("A8NReceiver.retained-"))).toHaveLength(0);

    // update to a different known build: previous bundle retained
    r = run(["install", b2.dir, "--target-root", target]);
    expect(r.status).toBe(0);
    expect(sha256(readFileSync(bundleBin(target)))).toBe(b2.sha);
    const retained = readdirSync(target).filter((f) =>
      f.startsWith("A8NReceiver.retained-"),
    );
    expect(retained).toHaveLength(1);
    expect(retained[0]).toContain(b1.sha.slice(0, 12));
    r = run(["verify", "--target-root", target]);
    expect(r.status).toBe(0);

    // uninstall removes everything we placed
    r = run(["uninstall", "--target-root", target]);
    expect(r.status).toBe(0);
    expect(existsSync(join(target, "A8NReceiver.plugin"))).toBe(false);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(false);
    expect(existsSync(join(target, "A8NReceiver.artifact.json"))).toBe(false);
    expect(readdirSync(target).filter((f) => f.includes("A8NReceiver"))).toHaveLength(0);

    // second uninstall refuses: nothing installed
    r = run(["uninstall", "--target-root", target]);
    expect(r.status).toBe(3);
  });

  it("refuses to overwrite a foreign bundle and never touches it", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    mkdirSync(join(target, "A8NReceiver.plugin", "Contents", "MacOS"), {
      recursive: true,
    });
    writeFileSync(bundleBin(target), "someone-elses-plugin");
    const foreignSha = sha256("someone-elses-plugin");

    const b = makeBuild("ours");
    const r = run(["install", b.dir, "--target-root", target]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("not provably ours");
    // Untouched: same bytes, no marker, no manifest.
    expect(sha256(readFileSync(bundleBin(target)))).toBe(foreignSha);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(false);

    // uninstall also refuses the foreign bundle
    const u = run(["uninstall", "--target-root", target]);
    expect(u.status).toBe(3);
    expect(existsSync(bundleBin(target))).toBe(true);
  });

  it("refuses a build output whose manifest does not match its binary", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b = makeBuild("tampered");
    // Corrupt the manifest: hash no longer describes the binary.
    writeFileSync(
      join(b.dir, "A8NReceiver.artifact.json"),
      JSON.stringify({ executableSha256: "0".repeat(64) }),
    );
    const r = run(["install", b.dir, "--target-root", target]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("hash mismatch");
    expect(existsSync(join(target, "A8NReceiver.plugin"))).toBe(false);
  });

  it("verify reports missing and mismatched deployments", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    let r = run(["verify", "--target-root", target]);
    expect(r.status).toBe(4);
    expect(r.stdout).toContain("MISSING");

    const b = makeBuild("v");
    expect(run(["install", b.dir, "--target-root", target]).status).toBe(0);
    // Corrupt the deployed binary behind the manifest's back.
    writeFileSync(bundleBin(target), "corrupted");
    r = run(["verify", "--target-root", target]);
    expect(r.status).toBe(4);
    expect(r.stdout).toContain("MISMATCH");
  });

  it("refuses when the existing bundle has no readable binary (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    // A bundle-shaped directory with no binary: cur is empty, and the
    // old script deleted it without any foreign check.
    mkdirSync(join(target, "A8NReceiver.plugin", "Contents", "MacOS"), {
      recursive: true,
    });
    writeFileSync(join(target, "A8NReceiver.plugin", "Contents", "Info.plist"), "broken");

    const b = makeBuild("ours");
    const r = run(["install", b.dir, "--target-root", target]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("no readable binary");
    // Untouched: the broken bundle is still exactly as found.
    expect(existsSync(join(target, "A8NReceiver.plugin", "Contents", "Info.plist"))).toBe(true);
    expect(existsSync(bundleBin(target))).toBe(false);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(false);
  });

  it("refuses when the existing bundle is a symbolic link (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const elsewhere = tmp();
    mkdirSync(join(elsewhere, "A8NReceiver.plugin", "Contents", "MacOS"), {
      recursive: true,
    });
    writeFileSync(bundleBin(elsewhere), "foreign-bytes");
    mkdirSync(target, { recursive: true });
    symlinkSync(join(elsewhere, "A8NReceiver.plugin"), join(target, "A8NReceiver.plugin"));

    const b = makeBuild("ours");
    const r = run(["install", b.dir, "--target-root", target]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("symbolic link");
    expect(existsSync(bundleBin(elsewhere))).toBe(true);
  });

  it("refuses install when a retained entry is unproven and touches nothing (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b1 = makeBuild("one");
    expect(run(["install", b1.dir, "--target-root", target]).status).toBe(0);

    // Plant a foreign retained squatter: right prefix, wrong content.
    // A retained entry is the renamed bundle dir (Contents/ at top).
    const squatter = join(target, "A8NReceiver.retained-" + "0".repeat(64));
    mkdirSync(join(squatter, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(squatter, "Contents", "MacOS", "A8NReceiver"), "not-our-retained-bytes");

    const b2 = makeBuild("two");
    const r = run(["install", b2.dir, "--target-root", target]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("not provably ours");
    // Zero changes: deployed bundle still b1, squatter still present.
    expect(sha256(readFileSync(bundleBin(target)))).toBe(b1.sha);
    expect(existsSync(join(squatter, "Contents", "MacOS", "A8NReceiver"))).toBe(true);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(true);
  });

  it("prunes proven retained generations and keeps only the previous one (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");
    const b3 = makeBuild("three");
    expect(run(["install", b1.dir, "--target-root", target]).status).toBe(0);
    expect(run(["install", b2.dir, "--target-root", target]).status).toBe(0);
    expect(run(["install", b3.dir, "--target-root", target]).status).toBe(0);

    const retained = readdirSync(target).filter((f) =>
      f.startsWith("A8NReceiver.retained-"),
    );
    // Only the immediately previous generation (b2) survives; the
    // proven b1 retained copy was pruned. The retained name carries
    // the full content hash.
    expect(retained).toEqual([`A8NReceiver.retained-${b2.sha}`]);
    expect(sha256(readFileSync(bundleBin(target)))).toBe(b3.sha);
  });

  it("accepts a legacy short-hash retained entry as proven and prunes it (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");
    const b3 = makeBuild("three");
    expect(run(["install", b1.dir, "--target-root", target]).status).toBe(0);
    expect(run(["install", b2.dir, "--target-root", target]).status).toBe(0);

    // Pre-#766 installs retained under a 12-hex prefix of the content
    // hash; upgraded machines still carry those entries. Plant one
    // holding b1's real bytes (still retained under its full-hash
    // name after the b2 install).
    const legacy = join(target, `A8NReceiver.retained-${b1.sha.slice(0, 12)}`);
    mkdirSync(join(legacy, "Contents", "MacOS"), { recursive: true });
    copyFileSync(
      join(target, `A8NReceiver.retained-${b1.sha}`, "Contents", "MacOS", "A8NReceiver"),
      join(legacy, "Contents", "MacOS", "A8NReceiver"),
    );

    expect(run(["install", b3.dir, "--target-root", target]).status).toBe(0);
    const retained = readdirSync(target).filter((f) =>
      f.startsWith("A8NReceiver.retained-"),
    );
    // Both proven generations (legacy b1 and current-scheme b1/b2
    // handling) resolve to the single previous generation b2.
    expect(retained).toEqual([`A8NReceiver.retained-${b2.sha}`]);
    expect(existsSync(legacy)).toBe(false);
  });

  it("refuses preflight when the manifest path is not a regular file (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b1 = makeBuild("one");
    expect(run(["install", b1.dir, "--target-root", target]).status).toBe(0);
    rmSync(join(target, "A8NReceiver.artifact.json"));
    mkdirSync(join(target, "A8NReceiver.artifact.json"));

    const b2 = makeBuild("two");
    const r = run(["install", b2.dir, "--target-root", target]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("not a regular file");
    expect(sha256(readFileSync(bundleBin(target)))).toBe(b1.sha);
  });

  it("rolls back to the previous deployment when the bundle swap fails (#766)", () => {
    const root = tmp();
    const target = join(root, "MediaCore");
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");
    expect(run(["install", b1.dir, "--target-root", target]).status).toBe(0);

    // An `mv` shim that fails exactly once — on the staged-bundle →
    // deployed-bundle rename — then delegates to the real mv. The
    // retained move (different destination name) passes through, and
    // the rollback move succeeds because the marker file exists.
    const shimDir = tmp();
    const markerFile = join(root, "mv-failed-once");
    const shim = join(shimDir, "mv");
    writeFileSync(
      shim,
      [
        "#!/bin/sh",
        `case "$2" in */A8NReceiver.plugin)`,
        `  if [ ! -f "${markerFile}" ]; then touch "${markerFile}"; exit 1; fi ;;`,
        "esac",
        'exec /bin/mv "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(shim, 0o755);

    const r = run(["install", b2.dir, "--target-root", target], {
      PATH: `${shimDir}:${process.env.PATH}`,
    });
    expect(r.status).toBe(3);
    expect(existsSync(markerFile)).toBe(true);
    // The previous bundle is restored byte-identical and verify passes.
    expect(sha256(readFileSync(bundleBin(target)))).toBe(b1.sha);
    const v = run(["verify", "--target-root", target]);
    expect(v.status).toBe(0);
    // No staged or half-installed bundle left behind.
    expect(
      readdirSync(target).filter((f) => f.includes("staging") || f.includes(".tmp-")),
    ).toHaveLength(0);
    expect(
      readdirSync(target).filter((f) => f.startsWith("A8NReceiver.retained-")),
    ).toHaveLength(0);
  });

  it("ignores A8N_INSTALL_SKIP_AE_CHECK at the default destination (#766)", () => {
    const root = tmp();
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const b = makeBuild("ours");
    // No --target-root: the default MediaCore under a fake HOME. The
    // skip flag must be inert here — the census runs and the script
    // says so.
    const result = spawnSync("sh", [SCRIPT, "install", b.dir], {
      encoding: "utf-8",
      env: { ...process.env, HOME: home, A8N_INSTALL_SKIP_AE_CHECK: "1" },
    });
    expect(result.stderr).toContain("A8N_INSTALL_SKIP_AE_CHECK ignored");
  });
});
