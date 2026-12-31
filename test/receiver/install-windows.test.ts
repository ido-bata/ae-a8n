/**
 * Managed install/verify/uninstall of the Windows A8NReceiver.aex
 * (#729, install-windows.ps1): the script is exercised against temp
 * target dirs with hand-built binary+manifest fixtures — no real AE,
 * no registry discovery, no Program Files.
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
  "install-windows.ps1",
);

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "a8n-install-win-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** A fake build output: .aex binary + artifact manifest. */
function makeBuild(tag: string): { dir: string; sha: string } {
  const dir = tmp();
  const binary = `fake-aex-binary-${tag}`;
  const sha = sha256(binary);
  writeFileSync(join(dir, "A8NReceiver.aex"), binary);
  writeFileSync(
    join(dir, "A8NReceiver.artifact.json"),
    JSON.stringify({
      v: 1,
      name: "A8NReceiver",
      os: "windows",
      arch: "x86_64",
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
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args],
    {
      encoding: "utf-8",
      env: { ...process.env, A8N_INSTALL_SKIP_AE_CHECK: "1" },
      timeout: 60_000,
    },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

const pluginBin = (root: string) => join(root, "A8NReceiver.aex");

// install-windows.ps1 is the Windows managed installer (#729); it is
// meaningless off win32.
const win32Only = describe.skipIf(process.platform !== "win32");

win32Only("receiver install-windows.ps1 (#729)", () => {
  it("installs, verifies, updates with retention, and uninstalls", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");

    let r = run(["install", b1.dir, "-TargetDir", target]);
    expect(r.status).toBe(0);
    expect(existsSync(pluginBin(target))).toBe(true);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(true);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b1.sha);

    r = run(["verify", "-TargetDir", target]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK");

    // reinstall same artifact: no retained copy
    r = run(["install", b1.dir, "-TargetDir", target]);
    expect(r.status).toBe(0);
    expect(
      readdirSync(target).filter((f) => f.startsWith("A8NReceiver.retained-")),
    ).toHaveLength(0);

    // update to a different known build: previous binary retained
    r = run(["install", b2.dir, "-TargetDir", target]);
    expect(r.status).toBe(0);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b2.sha);
    const retained = readdirSync(target).filter((f) =>
      f.startsWith("A8NReceiver.retained-"),
    );
    expect(retained).toHaveLength(1);
    expect(retained[0]).toContain(b1.sha.slice(0, 12));
    r = run(["verify", "-TargetDir", target]);
    expect(r.status).toBe(0);

    r = run(["uninstall", "-TargetDir", target]);
    expect(r.status).toBe(0);
    expect(existsSync(pluginBin(target))).toBe(false);
    expect(existsSync(join(target, "A8NReceiver.ae-a8n.json"))).toBe(false);
    expect(existsSync(join(target, "A8NReceiver.artifact.json"))).toBe(false);
    expect(
      readdirSync(target).filter((f) => f.includes("A8NReceiver")),
    ).toHaveLength(0);

    r = run(["uninstall", "-TargetDir", target]);
    expect(r.status).toBe(0); // nothing installed is reported, not refused
  });

  it("refuses to overwrite a foreign binary and never touches it", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    writeFileSync(pluginBin(target), "someone-elses-plugin");
    const b1 = makeBuild("one");

    const r = run(["install", b1.dir, "-TargetDir", target]);
    expect(r.status).toBe(3);
    expect(readFileSync(pluginBin(target), "utf-8")).toBe("someone-elses-plugin");

    const u = run(["uninstall", "-TargetDir", target]);
    expect(u.status).toBe(3);
    expect(readFileSync(pluginBin(target), "utf-8")).toBe("someone-elses-plugin");
  });

  it("refuses a non-windows manifest and a hash-mismatched binary", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });

    // os != windows
    const badOs = tmp();
    writeFileSync(join(badOs, "A8NReceiver.aex"), "x");
    writeFileSync(
      join(badOs, "A8NReceiver.artifact.json"),
      JSON.stringify({
        v: 1, name: "A8NReceiver", os: "darwin", arch: "arm64",
        pluginVersion: "0.8.0", protocol: 1,
        executableSha256: sha256("x"), builtAt: Date.now(),
      }),
    );
    expect(run(["install", badOs, "-TargetDir", target]).status).toBe(3);

    // manifest sha does not match the binary
    const badHash = tmp();
    writeFileSync(join(badHash, "A8NReceiver.aex"), "real-bytes");
    writeFileSync(
      join(badHash, "A8NReceiver.artifact.json"),
      JSON.stringify({
        v: 1, name: "A8NReceiver", os: "windows", arch: "x86_64",
        pluginVersion: "0.8.0", protocol: 1,
        executableSha256: sha256("other-bytes"), builtAt: Date.now(),
      }),
    );
    expect(run(["install", badHash, "-TargetDir", target]).status).toBe(3);
    expect(existsSync(pluginBin(target))).toBe(false);
  });
});
