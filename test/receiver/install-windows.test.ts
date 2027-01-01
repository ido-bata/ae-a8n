/**
 * Managed install/verify/uninstall/restore of the Windows A8NReceiver.aex
 * (#729, install-windows.ps1): the script is exercised against temp
 * target dirs with hand-built binary+manifest fixtures — no real AE,
 * no registry discovery, no Program Files.
 *
 * Audit coverage (#729 supervision): census failure refuses, the
 * legacy bypass flags are ignored, -TargetDir cannot aim at official
 * placement, reparse points refuse, the trio is replaced atomically
 * with rollback, foreign/unknown files are never touched, and
 * uninstall deletes only name+content-proven artifacts.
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

it("keeps the Windows installer ASCII-only", () => {
  expect(readFileSync(SCRIPT).every((byte) => byte < 128)).toBe(true);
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

function run(
  args: string[],
  envExtra: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const script = join(tmp(), "installer.ps1");
  const source = readFileSync(SCRIPT, "utf8");
  const fixture = source.replace(
    /^\$AE_REG_ROOT = .*$/m,
    () =>
      `$AE_REG_ROOT = '${envExtra.A8N_INSTALL_REG_ROOT ?? "HKCU:\\Software\\A8NMissingFixture"}'`,
  );
  expect(fixture).not.toBe(source);
  const mocked = fixture.replace(
    /^\$ErrorActionPreference = 'Stop'/m,
    () => String.raw`$script:calls = 0
function Get-CimInstance {
  $script:calls++
  if ($env:A8N_INSTALL_CENSUS_FAIL -eq '1') { throw 'fixture census failed' }
  if ($env:A8N_TEST_RUNNING -eq '1' -or ($env:A8N_TEST_RUNNING -eq 'late' -and $script:calls -gt 1)) { return 1 }
}
function Remove-Item {
  param([string]$LiteralPath, [switch]$Force, [switch]$Recurse)
  if ($env:A8N_TEST_PARTIAL_CLEANUP -eq '1' -and $Recurse -and $LiteralPath -like '*.a8n-rollback-*') {
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath (Join-Path $LiteralPath 'A8NReceiver.aex') -Force
    throw 'fixture partial cleanup'
  }
  Microsoft.PowerShell.Management\Remove-Item @PSBoundParameters
}
$ErrorActionPreference = 'Stop'`,
  );
  expect(mocked).not.toBe(fixture);
  writeFileSync(script, mocked);
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
    {
      encoding: "utf-8",
      windowsHide: true,
      env: {
        ...process.env,
        ...envExtra,
        PSModulePath: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"),
        A8N_INSTALL_SKIP_AE_CHECK: "1",
        A8N_INSTALL_REG_ROOT: "HKCU:\\Software\\A8NMissingFixture",
      },
      timeout: 60_000,
    },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}


function expectStatus(
  r: { status: number | null; stdout: string; stderr: string },
  code: number,
) {
  expect(r.status, `stdout=${r.stdout} stderr=${r.stderr}`).toBe(code);
}

const pluginBin = (root: string) => join(root, "A8NReceiver.aex");
const manifestName = "A8NReceiver.artifact.json";
const markerName = "A8NReceiver.ae-a8n.json";
const retainedBins = (root: string) =>
  readdirSync(root).filter(
    (f) => f.startsWith("A8NReceiver.retained-") && !f.endsWith(".json"),
  );

function trioHashes(root: string) {
  return {
    aex: existsSync(pluginBin(root)) ? sha256(readFileSync(pluginBin(root))) : null,
    manifest: existsSync(join(root, manifestName))
      ? sha256(readFileSync(join(root, manifestName)))
      : null,
    marker: existsSync(join(root, markerName))
      ? sha256(readFileSync(join(root, markerName)))
      : null,
  };
}

// install-windows.ps1 is the Windows managed installer (#729); it is
// meaningless off win32.
const win32Only = describe.skipIf(process.platform !== "win32");

// Each case drives several powershell.exe spawns; CI runners are
// far slower than a dev box, so the default 5s test timeout is too
// tight even though every individual spawn has its own 60s cap.
const INSTALL_TIMEOUT = 120_000;

win32Only("receiver install-windows.ps1 (#729)", () => {
  it("installs, verifies, updates with retention, restores, and uninstalls", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");

    let r = run(["install", b1.dir, "-TargetDir", target]);
    expectStatus(r, 0);
    expect(existsSync(pluginBin(target))).toBe(true);
    expect(existsSync(join(target, markerName))).toBe(true);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b1.sha);

    r = run(["verify", "-TargetDir", target]);
    expectStatus(r, 0);
    expect(r.stdout).toContain("OK");

    // reinstall same artifact: no retained copy
    r = run(["install", b1.dir, "-TargetDir", target]);
    expectStatus(r, 0);
    expect(retainedBins(target)).toHaveLength(0);

    // update to a different known build: previous trio retained as a unit
    r = run(["install", b2.dir, "-TargetDir", target]);
    expectStatus(r, 0);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b2.sha);
    const retained = retainedBins(target);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toContain(b1.sha.slice(0, 12));
    const base = retained[0];
    expect(existsSync(join(target, `${base}.artifact.json`))).toBe(true);
    expect(existsSync(join(target, `${base}.ae-a8n.json`))).toBe(true);
    r = run(["verify", "-TargetDir", target]);
    expectStatus(r, 0);

    // restore promotes the retained generation back; the live trio is
    // itself retained so the operation stays reversible.
    r = run(["restore", "-TargetDir", target]);
    expectStatus(r, 0);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b1.sha);
    r = run(["verify", "-TargetDir", target]);
    expectStatus(r, 0);
    expect(retainedBins(target).length).toBeGreaterThanOrEqual(2);

    r = run(["uninstall", "-TargetDir", target]);
    expectStatus(r, 0);
    expect(existsSync(pluginBin(target))).toBe(false);
    expect(existsSync(join(target, manifestName))).toBe(false);
    expect(existsSync(join(target, markerName))).toBe(false);
    expect(
      readdirSync(target).filter((f) => f.includes("A8NReceiver")),
    ).toHaveLength(0);

    r = run(["uninstall", "-TargetDir", target]);
    expectStatus(r, 0); // nothing installed is reported, not refused
  }, INSTALL_TIMEOUT);

  it("refuses to overwrite a foreign binary and never touches it", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    writeFileSync(pluginBin(target), "someone-elses-plugin");
    const b1 = makeBuild("one");

    const r = run(["install", b1.dir, "-TargetDir", target]);
    expectStatus(r, 3);
    expect(readFileSync(pluginBin(target), "utf-8")).toBe("someone-elses-plugin");

    const u = run(["uninstall", "-TargetDir", target]);
    expect(u.status).toBe(3);
    expect(readFileSync(pluginBin(target), "utf-8")).toBe("someone-elses-plugin");
  }, INSTALL_TIMEOUT);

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
        pluginVersion: "0.8.0", buildId: "bad-os", protocol: 1,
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
        pluginVersion: "0.8.0", buildId: "bad-hash", protocol: 1,
        executableSha256: sha256("other-bytes"), builtAt: Date.now(),
      }),
    );
    expect(run(["install", badHash, "-TargetDir", target]).status).toBe(3);
    expect(existsSync(pluginBin(target))).toBe(false);
  }, INSTALL_TIMEOUT);

  it("refuses a manifest missing contract fields (arch/version/protocol)", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    // Manifest without the arch field.
    const dir = tmp();
    writeFileSync(join(dir, "A8NReceiver.aex"), "fake-aex-binary-noarch");
    writeFileSync(
      join(dir, "A8NReceiver.artifact.json"),
      JSON.stringify({
        v: 1, name: "A8NReceiver", os: "windows",
        pluginVersion: "0.8.0", protocol: 1,
        executableSha256: sha256("fake-aex-binary-noarch"),
        builtAt: Date.now(),
      }),
    );
    expect(run(["install", dir, "-TargetDir", target]).status).toBe(3);
    expect(existsSync(pluginBin(target))).toBe(false);
  }, INSTALL_TIMEOUT);

  it.each([
    ["v", 2],
    ["protocol", "1"],
    ["pluginVersion", "bogus"],
    ["buildId", "  "],
    ["name", "a8nreceiver"],
    ["os", "Windows"],
    ["arch", "X86_64"],
  ])("refuses invalid manifest %s", (field, value) => {
    const target = tmp();
    const build = makeBuild("invalid");
    const path = join(build.dir, manifestName);
    const manifest = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    manifest[field] = value;
    writeFileSync(path, JSON.stringify(manifest));
    expectStatus(run(["install", build.dir, "-TargetDir", target]), 3);
    expect(readdirSync(target)).toHaveLength(0);
  }, INSTALL_TIMEOUT);

  it("accepts a semantic version with prerelease and build metadata", () => {
    const target = tmp();
    const build = makeBuild("semver");
    const path = join(build.dir, manifestName);
    const manifest = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    manifest.pluginVersion = "1.2.3-rc.1+build.5";
    writeFileSync(path, JSON.stringify(manifest));
    expectStatus(run(["install", build.dir, "-TargetDir", target]), 0);
    expectStatus(run(["verify", "-TargetDir", target]), 0);
  }, INSTALL_TIMEOUT);

  it("refuses when the AE census fails and leaves the target untouched", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");

    const r = run(["install", b1.dir, "-TargetDir", target], {
      A8N_INSTALL_CENSUS_FAIL: "1",
    });
    expectStatus(r, 3);
    expect(r.stderr).toContain("census");
    expect(existsSync(pluginBin(target))).toBe(false);
    expect(readdirSync(target).filter((f) => f.includes("A8N"))).toHaveLength(0);
  }, INSTALL_TIMEOUT);

  it("requires -AeVersion for mutating commands on official placement", () => {
    const b1 = makeBuild("one");
    // No -TargetDir: the official branch refuses before any registry or
    // filesystem mutation because the target set must be explicit.
    const r = run(["install", b1.dir]);
    expectStatus(r, 3);
    expect(r.stderr).toContain("-AeVersion");
    const u = run(["uninstall"]);
    expect(u.status).toBe(3);
  }, INSTALL_TIMEOUT);

  it("refuses a running AE even with the legacy census bypass set", () => {
    const target = tmp();
    const r = run(["install", makeBuild("one").dir, "-TargetDir", target], {
      A8N_TEST_RUNNING: "1",
    });
    expectStatus(r, 3);
    expect(r.stderr).toContain("is running");
    expect(readdirSync(target)).toHaveLength(0);
  }, INSTALL_TIMEOUT);

  it("refuses when AE starts after preflight", () => {
    const target = tmp();
    const r = run(["install", makeBuild("one").dir, "-TargetDir", target], {
      A8N_TEST_RUNNING: "late",
    });
    expectStatus(r, 3);
    expect(r.stderr).toContain("started during install");
    expect(readdirSync(target)).toHaveLength(0);
  }, INSTALL_TIMEOUT);

  it("refuses -TargetDir inside an official PluginInstallPath", () => {
    const root = tmp();
    const official = join(root, "official-plug-ins");
    const nested = join(official, "nested");
    mkdirSync(nested, { recursive: true });
    // Fake registry root (HKCU, writable without elevation) declares
    // $official as the PluginInstallPath for a fake AE version. reg.exe
    // wants the ROOTDKEY form; PowerShell wants the HKCU: drive form.
    const suffix = sha256(root);
    const regKey = "HKCU\\Software\\A8NInstallTest" + suffix;
    const psRoot = "HKCU:\\Software\\A8NInstallTest" + suffix;
    const added = spawnSync("reg.exe", [
      "add", `${regKey}\\26.5`, "/v", "PluginInstallPath",
      "/t", "REG_SZ", "/d", official, "/f",
    ]);
    expect(added.status).toBe(0);
    try {
      const b1 = makeBuild("one");
      const r = run(["install", b1.dir, "-TargetDir", nested], {
        A8N_INSTALL_REG_ROOT: psRoot,
      });
      expectStatus(r, 3);
      expect(r.stderr).toContain("official PluginInstallPath");
      const filtered = run(["install", b1.dir, "-TargetDir", nested, "-AeVersion", "99.0"], {
        A8N_INSTALL_REG_ROOT: psRoot,
      });
      expectStatus(filtered, 3);
      expect(filtered.stderr).toContain("official PluginInstallPath");
      expect(readdirSync(nested)).toHaveLength(0);
      // The seam itself still works outside official placement.
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere, { recursive: true });
      const ok = run(["install", b1.dir, "-TargetDir", elsewhere], {
        A8N_INSTALL_REG_ROOT: psRoot,
      });
      expect(ok.status).toBe(0);
    } finally {
      spawnSync("reg.exe", ["delete", regKey, "/f"]);
    }
  }, INSTALL_TIMEOUT);

  it("refuses a target dir reachable through a junction", () => {
    const root = tmp();
    const real = join(root, "real-plug-ins");
    mkdirSync(real, { recursive: true });
    const link = join(root, "plug-ins-link");
    const mk = spawnSync("cmd.exe", ["/c", "mklink", "/J", link, real], {
      encoding: "utf-8",
    });
    if (mk.status !== 0) return; // junction creation unavailable
    const b1 = makeBuild("one");
    const r = run(["install", b1.dir, "-TargetDir", link]);
    expectStatus(r, 3);
    expect(r.stderr).toContain("reparse");
    expect(readdirSync(real)).toHaveLength(0);
  }, INSTALL_TIMEOUT);

  it("rolls back to the exact prior trio on mid-install failure", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");

    expect(run(["install", b1.dir, "-TargetDir", target]).status).toBe(0);
    const before = trioHashes(target);

    for (const point of ["after-manifest", "after-marker", "post-aex"]) {
      const r = run(["install", b2.dir, "-TargetDir", target], {
        A8N_INSTALL_FAIL_AFTER: point,
      });
      expectStatus(r, 3);
      expect(r.stderr).toContain("rolled back");
      // Every pre-existing byte is back: binary, manifest, marker.
      const after = trioHashes(target);
      expect(after.aex).toBe(before.aex);
      expect(after.manifest).toBe(before.manifest);
      expect(after.marker).toBe(before.marker);
      // No staged or rollback residue may remain.
      expect(
        readdirSync(target).filter(
          (f) => f.includes(".stage-") || f.includes(".a8n-rollback-"),
        ),
      ).toHaveLength(0);
      // verify still passes on the restored trio.
      expect(run(["verify", "-TargetDir", target]).status).toBe(0);
    }
  }, INSTALL_TIMEOUT);

  it("removes only newly published files when a first install fails", () => {
    const target = tmp();
    const build = makeBuild("one");
    for (const point of ["after-manifest", "after-marker", "post-aex"]) {
      const r = run(["install", build.dir, "-TargetDir", target], {
        A8N_INSTALL_FAIL_AFTER: point,
      });
      expectStatus(r, 3);
      expect(r.stderr).toContain("rolled back");
      expect(readdirSync(target)).toHaveLength(0);
    }
  }, INSTALL_TIMEOUT);

  it("preserves the live binary if cleanup removes a rollback backup", () => {
    const target = tmp();
    const first = makeBuild("one");
    const second = makeBuild("two");
    expectStatus(run(["install", first.dir, "-TargetDir", target]), 0);
    const r = run(["install", second.dir, "-TargetDir", target], {
      A8N_TEST_PARTIAL_CLEANUP: "1",
    });
    expectStatus(r, 3);
    expect(r.stderr).toContain("rollback or cleanup failed");
    expect(sha256(readFileSync(pluginBin(target)))).toBe(second.sha);
    expectStatus(run(["verify", "-TargetDir", target]), 0);
    const retained = retainedBins(target);
    expect(retained).toHaveLength(1);
    expect(sha256(readFileSync(join(target, retained[0]!)))).toBe(first.sha);
    expect(readdirSync(target).some((name) => name.startsWith(".a8n-rollback-"))).toBe(true);
  }, INSTALL_TIMEOUT);

  it("rolls back failed restore without changing any existing files", () => {
    const target = tmp();
    expectStatus(run(["install", makeBuild("one").dir, "-TargetDir", target]), 0);
    expectStatus(run(["install", makeBuild("two").dir, "-TargetDir", target]), 0);
    const snapshot = () =>
      readdirSync(target).sort().map((name) => [name, sha256(readFileSync(join(target, name)))]);
    const before = snapshot();
    for (const point of ["after-manifest", "after-marker", "post-aex"]) {
      const r = run(["restore", "-TargetDir", target], { A8N_INSTALL_FAIL_AFTER: point });
      expectStatus(r, 3);
      expect(r.stderr).toContain("rolled back");
      expect(snapshot()).toEqual(before);
    }
  }, INSTALL_TIMEOUT);

  it("refuses on foreign or inconsistent sidecars and preserves them", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");
    expect(run(["install", b1.dir, "-TargetDir", target]).status).toBe(0);

    // Unparseable marker: refused, every byte preserved.
    writeFileSync(join(target, markerName), "not-json-at-all");
    const markerBytes = readFileSync(join(target, markerName));
    let r = run(["install", b2.dir, "-TargetDir", target]);
    expectStatus(r, 3);
    expect(readFileSync(join(target, markerName))).toEqual(markerBytes);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b1.sha);

    // Marker attesting a different sha than the deployed trio: refused.
    const forged = JSON.parse(
      readFileSync(join(target, manifestName), "utf-8"),
    ) as { executableSha256: string };
    forged.executableSha256 = b2.sha;
    writeFileSync(join(target, markerName), JSON.stringify(forged));
    r = run(["install", b2.dir, "-TargetDir", target]);
    expectStatus(r, 3);
    expect(sha256(readFileSync(pluginBin(target)))).toBe(b1.sha);
  }, INSTALL_TIMEOUT);

  it("verify reports an incomplete trio as failed", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");
    expect(run(["install", b1.dir, "-TargetDir", target]).status).toBe(0);
    rmSync(join(target, markerName));
    const r = run(["verify", "-TargetDir", target]);
    expectStatus(r, 4);
    expect(r.stdout).toContain("INCOMPLETE");
    const before = trioHashes(target);
    expectStatus(run(["install", b1.dir, "-TargetDir", target]), 3);
    expect(trioHashes(target)).toEqual(before);
    expectStatus(run(["uninstall", "-TargetDir", target]), 3);
    expect(trioHashes(target)).toEqual(before);
  }, INSTALL_TIMEOUT);

  it.each([null, "1", 0])("refuses an invalid marker timestamp %s", (installedAt) => {
    const target = tmp();
    const build = makeBuild("one");
    expectStatus(run(["install", build.dir, "-TargetDir", target]), 0);
    const path = join(target, markerName);
    const marker = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    marker.installedAt = installedAt;
    writeFileSync(path, JSON.stringify(marker));
    const before = trioHashes(target);
    expectStatus(run(["uninstall", "-TargetDir", target]), 3);
    expect(trioHashes(target)).toEqual(before);
  }, INSTALL_TIMEOUT);

  it("preflights retained sidecar reparse points before uninstall", () => {
    const target = tmp();
    const other = tmp();
    const build = makeBuild("one");
    expectStatus(run(["install", build.dir, "-TargetDir", target]), 0);
    const link = join(target, "A8NReceiver.retained-test.ae-a8n.json");
    const mk = spawnSync("cmd.exe", ["/c", "mklink", "/J", link, other], {
      encoding: "utf-8",
    });
    expect(mk.status, mk.stderr).toBe(0);
    const before = trioHashes(target);
    const r = run(["uninstall", "-TargetDir", target]);
    expectStatus(r, 3);
    expect(r.stderr).toContain("reparse");
    expect(trioHashes(target)).toEqual(before);
    expect(readdirSync(other)).toHaveLength(0);
  }, INSTALL_TIMEOUT);

  it("uninstall never deletes unproven sidecar or retained files", () => {
    const root = tmp();
    const target = join(root, "Plug-ins");
    mkdirSync(target, { recursive: true });
    const b1 = makeBuild("one");
    const b2 = makeBuild("two");
    expect(run(["install", b1.dir, "-TargetDir", target]).status).toBe(0);
    expect(run(["install", b2.dir, "-TargetDir", target]).status).toBe(0);

    // A foreign retained-named file whose name does not prove its
    // content must survive uninstall.
    const foreignName = "A8NReceiver.retained-20200101T000000Z-deadbeef1234-abcdef";
    const foreign = join(target, foreignName);
    writeFileSync(foreign, "foreign-bytes");
    const u = run(["uninstall", "-TargetDir", target]);
    expect(u.status).toBe(0);
    expect(existsSync(foreign)).toBe(true);
    expect(readFileSync(foreign, "utf-8")).toBe("foreign-bytes");
    // Ours-by-name retained trios are removed with the install; only
    // the unproven foreign file remains.
    expect(retainedBins(target)).toEqual([foreignName]);
    expect(
      readdirSync(target).filter((f) => f.startsWith("A8NReceiver.retained-")),
    ).toEqual([foreignName]);
  }, INSTALL_TIMEOUT);
});
