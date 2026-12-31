import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

/**
 * Canonical spelling for fake Windows install roots in tests.
 *
 * `fs.realpathSync` resolves links and junctions but NOT DOS 8.3
 * short-name segments: CI TEMP arrives with a `RUNNER~1`-style
 * segment and Node hands the same spelling back. An install path that
 * still carries
 * one makes every install-scope comparison undecidable by design
 * (#332), so the kernel's own `GetLongPathName` expansion runs after
 * realpath — a no-op on already-long spellings. Non-Windows hosts have
 * no 8.3 names and skip the spawn entirely.
 */
export function canonicalWindowsPath(path: string): string {
  const resolved = realpathSync(path);
  if (process.platform !== "win32") return resolved;
  const b64 = Buffer.from(resolved, "utf-8").toString("base64");
  const script = [
    "$src = @'",
    "using System;using System.Runtime.InteropServices;using System.Text;",
    "public static class LongPath {",
    '  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]',
    "  public static extern uint GetLongPathName(string a, StringBuilder b);",
    "}",
    "'@",
    "Add-Type -TypeDefinition $src -Language CSharp",
    `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))`,
    "$sb = New-Object System.Text.StringBuilder 32767",
    "[void][LongPath]::GetLongPathName($p, $sb)",
    "$sb.ToString()",
  ].join("\n");
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf-8", timeout: 15_000, windowsHide: true },
    ).trim();
    return out.length > 0 ? out : resolved;
  } catch {
    return resolved;
  }
}
