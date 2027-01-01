/**
 * Measuring the agent's own window-station session.
 *
 * `--session-id` is a claim made by whoever started the process. A scheduled
 * task in session 0 can claim session 1 and the flag will believe it. The
 * agent therefore reads its own session id from the OS and refuses to poll
 * when the claim and the measurement disagree.
 *
 * The measurement is implemented with PowerShell's
 * `Process.SessionId`, which is the documented user-facing accessor for the
 * current process's session. Whether it runs and answers on a real host is a
 * real-host question; the fake-host tests inject the measurement.
 */

import { execFileSync } from "node:child_process";

const MEASURE_TIMEOUT_MS = 5_000;

const SESSION_SCRIPT = "[System.Diagnostics.Process]::GetCurrentProcess().SessionId";

/**
 * `WTSGetActiveConsoleSessionId` returns the session attached to the
 * physical console — the desktop the person at the machine is looking at.
 * 0xFFFFFFFF means no session holds the console; it is reported as null,
 * never as a session id.
 */
const CONSOLE_SESSION_SCRIPT = `
$sig = '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();'
Add-Type -MemberDefinition $sig -Name AeA8nWts -Namespace AeA8n -ErrorAction Stop
[uint32]$id = [AeA8n.AeA8nWts]::WTSGetActiveConsoleSessionId()
if ($id -eq 0xFFFFFFFF) { 'none' } else { [string]$id }
`;

/**
 * The session id attached to the physical console, measured by the OS.
 * Null when it cannot be measured or no session holds the console: an
 * unknown console owner must never be read as "not the console".
 */
export function measureConsoleSessionId(): number | null {
  if (process.platform !== "win32") {
    return null;
  }
  let output: string;
  try {
    output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", CONSOLE_SESSION_SCRIPT],
      { encoding: "utf-8", timeout: MEASURE_TIMEOUT_MS, windowsHide: true },
    );
  } catch {
    return null;
  }
  const text = output.trim();
  if (text === "none") {
    return null;
  }
  if (!/^\d+$/u.test(text)) {
    return null;
  }
  const sessionId = Number(text);
  return Number.isSafeInteger(sessionId) ? sessionId : null;
}

/**
 * The current process's own session id, measured once per process.
 *
 * A process's session membership is fixed at creation — it cannot change —
 * so a measured id stays true for the process's whole life, and every
 * caller (session-open recovery wiring, per-action session re-proof,
 * supervision) would otherwise pay a fresh synchronous `powershell.exe`
 * spawn for the same answer. Only a *successful* measurement is cached:
 * null means "could not measure", which is transient and must be retried,
 * never remembered as an answer.
 */
let ownSessionId: number | undefined;

/**
 * Test seam: forgets the memoized own-session measurement so a test can
 * observe fresh spawns. Production callers never need it.
 */
export function resetWindowsSessionMeasurement(): void {
  ownSessionId = undefined;
}

/**
 * The current process's session id, measured by the OS. Null when it cannot
 * be measured: an unknown session is never treated as interactive.
 */
export function measureWindowsSessionId(): number | null {
  if (process.platform !== "win32") {
    return null;
  }
  if (ownSessionId !== undefined) {
    return ownSessionId;
  }
  let output: string;
  try {
    output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", SESSION_SCRIPT],
      { encoding: "utf-8", timeout: MEASURE_TIMEOUT_MS, windowsHide: true },
    );
  } catch {
    return null;
  }
  const text = output.trim();
  if (!/^\d+$/u.test(text)) {
    return null;
  }
  const sessionId = Number(text);
  if (!Number.isSafeInteger(sessionId)) {
    return null;
  }
  ownSessionId = sessionId;
  return sessionId;
}

/**
 * Refuses when the claimed session is not the measured one. Returns the
 * measured id, which is what the rest of the agent must use.
 */
export function resolveSessionId(
  claimed: number,
  measure: () => number | null,
): { readonly ok: true; readonly sessionId: number } | { readonly ok: false; readonly detail: string } {
  const measured = measure();
  if (measured === null) {
    return {
      ok: false,
      detail:
        "the agent's own session could not be measured; a claimed session id is not evidence " +
        "of an interactive desktop",
    };
  }
  if (measured !== claimed) {
    return {
      ok: false,
      detail:
        `--session-id ${claimed} does not match the measured session ${measured}; ` +
        "the claim is not trusted",
    };
  }
  return { ok: true, sessionId: measured };
}
