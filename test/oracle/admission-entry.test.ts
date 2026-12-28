import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runProbe } from "../../scripts/realhost-oracle/probe.mjs";
import { ORACLE_ADMIT_ENV } from "../../scripts/realhost-oracle/admission.mjs";

const execFileAsync = promisify(execFile);
const U4_COMP = fileURLToPath(
  new URL("../../scripts/realhost-oracle/u4-comp.mjs", import.meta.url),
);
const APP = "/nonexistent/Adobe After Effects 2027.app";

describe("oracle entry points refuse before any real-host contact", () => {
  it("u4-comp exits 2 with an admission refusal when unauthorized", async () => {
    const work = mkdtempSync(join(tmpdir(), "u4-entry-"));
    const env = { ...process.env };
    delete env[ORACLE_ADMIT_ENV];
    await expect(
      execFileAsync(
        process.execPath,
        [
          U4_COMP,
          "--package", "/nonexistent-package",
          "--install-dir", "/nonexistent-install",
          "--work-dir", work,
          "--app-path", APP,
        ],
        { env, timeout: 15_000 },
      ),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("admission refused"),
    });
    // Refusal precedes package import and launch: no session dirs exist.
    expect(readdirSync(work)).toEqual(["oracle"]);
  });

  it("u4-comp refuses a mismatched target even when another is authorized", async () => {
    const work = mkdtempSync(join(tmpdir(), "u4-entry-"));
    const env = {
      ...process.env,
      [ORACLE_ADMIT_ENV]: "/authorized/Other After Effects.app",
    };
    await expect(
      execFileAsync(
        process.execPath,
        [
          U4_COMP,
          "--package", "/nonexistent-package",
          "--install-dir", "/nonexistent-install",
          "--work-dir", work,
          "--app-path", APP,
        ],
        { env, timeout: 15_000 },
      ),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("not an authorized oracle target"),
    });
  });

  it("u4-comp refuses an env-authorized target while the route is unqualified", async () => {
    const work = mkdtempSync(join(tmpdir(), "u4-entry-"));
    const env = { ...process.env, [ORACLE_ADMIT_ENV]: APP };
    await expect(
      execFileAsync(
        process.execPath,
        [
          U4_COMP,
          "--package", "/nonexistent-package",
          "--install-dir", "/nonexistent-install",
          "--work-dir", work,
          "--app-path", APP,
        ],
        { env, timeout: 15_000 },
      ),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("oracle qualification refused"),
    });
    // Zero launches and zero session dirs: refusal precedes package
    // import even though the env admission passed.
    expect(readdirSync(work)).toEqual(["oracle"]);
  });

  it("runProbe refuses an env-authorized target while the route is unqualified", async () => {
    const work = mkdtempSync(join(tmpdir(), "u4-probe-"));
    await expect(
      runProbe({
        appPath: APP,
        workDir: work,
        timeoutMs: 1_000,
        env: { [ORACLE_ADMIT_ENV]: APP },
      }),
    ).rejects.toMatchObject({ name: "OracleAdmissionError" });
    expect(readdirSync(work)).toEqual([]);
  });

  it("runProbe refuses before writing the script or spawning osascript", async () => {
    const work = mkdtempSync(join(tmpdir(), "u4-probe-"));
    await expect(
      runProbe({
        appPath: APP,
        workDir: work,
        timeoutMs: 1_000,
        env: {},
      }),
    ).rejects.toMatchObject({ name: "OracleAdmissionError" });
    expect(readdirSync(work)).toEqual([]);
  });
});
