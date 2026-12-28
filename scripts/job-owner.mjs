import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Windows PowerShell 5.1 can exit silently under DETACHED_PROCESS. Detach
// Node instead. Detachment is not Windows Job membership evidence.
const nonce = process.argv[2];
if (process.platform !== "win32" || process.arch !== "x64" ||
    process.argv.length !== 3 || !/^[0-9a-f]{32}$/.test(nonce)) {
  throw new Error("BLOCKED: fixed Windows synthetic job only");
}
// The complete grant, not spawning the owner, transfers execution authority.
// EOF or cancellation before the grant cannot start PowerShell.
const timer = setTimeout(() => process.exit(2), 5_000);
const grant = await new Promise(resolve => {
  let message = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    message += chunk;
    if (message.length > 32) process.exit(2);
  });
  process.stdin.once("end", () => resolve(message));
});
clearTimeout(timer);
if (grant !== nonce) throw new Error("BLOCKED: ownership not transferred");
const owner = spawnSync(
  String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
  ["-NoProfile", "-NonInteractive", "-File", fileURLToPath(new URL("./job-watchdog.ps1", import.meta.url)),
    "--win32-synthetic", nonce],
  { windowsHide: true, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
);
if (owner.error || owner.status !== 0 || owner.stderr || !owner.stdout?.trim()) {
  throw new Error(`QUARANTINE: no clean owner result (${owner.status})`, { cause: owner.error });
}
process.stdout.write(owner.stdout);
