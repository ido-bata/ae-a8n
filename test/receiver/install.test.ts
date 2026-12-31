/**
 * Managed install/verify/uninstall of the A8NReceiver bundle (#754,
 * #729 conditions): the script is exercised against temp target roots
 * with hand-built bundle+manifest fixtures — no real AE, no real
 * MediaCore placement.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("sh", [SCRIPT, ...args], {
    encoding: "utf-8",
    env: { ...process.env, A8N_INSTALL_SKIP_AE_CHECK: "1" },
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
// placement (#729); the Windows counterpart is install-windows.ps1,
// exercised in install-windows.test.ts.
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
});
