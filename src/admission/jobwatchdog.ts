/** Win32 synthetic containment probe only. Never admits a real-host route. */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type SyntheticClosure = {
  readonly runId: string;
  readonly pid: number;
  readonly startFileTime: string;
  readonly tMs: 2000;
  readonly dMs: 5000;
  readonly frequency: number;
  readonly armedTicks: number;
  readonly resumedTicks: number;
  readonly requestTicks: number;
  readonly returnedTicks: number;
  readonly zeroTicks: number;
  readonly terminated: true;
  readonly resumedMs: number;
  readonly forcedMs: number;
  readonly zeroMs: number;
  readonly active: 0;
};

function elapsed(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Only a private child pipe is consumed, never a shared marker or PID file. */
export function parseSyntheticClosure(stdout: string, runId: string): SyntheticClosure {
  const v = JSON.parse(stdout) as Partial<SyntheticClosure> | null;
  if (
    !/^[0-9a-f]{32}$/.test(runId) || v?.runId !== runId ||
    !elapsed(v.pid) || v.pid === 0 ||
    typeof v.startFileTime !== "string" || !/^[1-9]\d{17}$/.test(v.startFileTime) ||
    v.tMs !== 2000 || v.dMs !== 5000 || v.active !== 0 ||
    !elapsed(v.frequency) || v.frequency < 1000 || v.frequency > 1e12 ||
    !elapsed(v.armedTicks) || !elapsed(v.resumedTicks) || v.armedTicks > v.resumedTicks ||
    !elapsed(v.requestTicks) || v.resumedTicks >= v.requestTicks ||
    v.requestTicks > 2 * v.frequency || v.requestTicks * 10 < 19 * v.frequency ||
    v.terminated !== true || !elapsed(v.returnedTicks) || v.returnedTicks < v.requestTicks ||
    !elapsed(v.zeroTicks) || v.zeroTicks < v.returnedTicks || v.zeroTicks >= 5 * v.frequency ||
    v.resumedMs !== Math.floor(v.resumedTicks * 1000 / v.frequency) ||
    v.forcedMs !== Math.floor(v.requestTicks * 1000 / v.frequency) ||
    v.zeroMs !== Math.floor(v.zeroTicks * 1000 / v.frequency)
  ) {
    throw new Error("Invalid Win32 synthetic closure");
  }
  return v as SyntheticClosure;
}

/** A checkout-local interlock for the fixed fixture, not a real-host lease. */
export class SyntheticLease {
  constructor(private readonly root: string, private readonly candidate: string) {}

  claim(runId: string): void {
    if (!/^[0-9a-f]{32}$/.test(runId) || !/^[0-9a-f]{64}$/.test(this.candidate)) {
      throw new Error("Invalid fixture identity");
    }
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(this.root, "pending"), this.identity(runId),
        { flag: "wx", mode: 0o600, flush: true });
    } catch (cause) {
      throw new Error("QUARANTINE: unresolved synthetic attempt or inaccessible lease", { cause });
    }
  }

  private identity(runId: string): string {
    return JSON.stringify({ runId, candidate: this.candidate });
  }

  settle(runId: string, output: string): SyntheticClosure {
    const closure = parseSyntheticClosure(output, runId);
    const pending = join(this.root, "pending");
    if (readFileSync(pending, "utf8") !== this.identity(runId)) {
      throw new Error("QUARANTINE: attempt or candidate changed");
    }
    // The exclusive receipt fences concurrent or replayed releases. A crash
    // between writes leaves the pending claim in place, never an empty slot.
    writeFileSync(join(this.root, `${runId}.json`), output, { flag: "wx", flush: true, mode: 0o600 });
    renameSync(pending, join(this.root, `${runId}.claim`));
    return closure;
  }
}

export async function runWin32SyntheticJob(...args: never[]): Promise<SyntheticClosure> {
  if (args.length !== 0) throw new Error("BLOCKED: no synthetic job options allowed");
  if (process.platform !== "win32" || process.arch !== "x64" ||
      !release().startsWith("10.") || Number(release().split(".")[2]) < 14393) {
    throw new Error("BLOCKED: requires x64 Windows 10 1607 or newer");
  }

  const runId = randomBytes(16).toString("hex");
  const script = fileURLToPath(new URL("../../scripts/job-owner.mjs", import.meta.url));
  const candidate = createHash("sha256");
  for (const path of [import.meta.url, "../../scripts/job-owner.mjs", "../../scripts/job-watchdog.ps1",
    "../../scripts/job-boundary.cs"]) {
    candidate.update(createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest());
  }
  const lease = new SyntheticLease(fileURLToPath(new URL("../../.tmp/runs/win32-synthetic/", import.meta.url)),
    candidate.digest("hex"));
  lease.claim(runId);
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const owner = spawn(process.execPath, [script, runId], {
        detached: true, windowsHide: true, timeout: 35_000,
        stdio: ["pipe", "pipe", "pipe"],
      });
      owner.stdin.once("error", reject);
      owner.once("spawn", () => owner.stdin.end(runId));
      let output = "";
      let errors = "";
      owner.stdout.setEncoding("utf8").on("data", (s: string) => { output += s; });
      owner.stderr.setEncoding("utf8").on("data", (s: string) => { errors += s; });
      owner.once("error", reject);
      owner.once("close", (code) => {
        if (code === 0 && !errors) resolve(output);
        else reject(new Error(`Win32 owner exited ${String(code)}: ${errors}`));
      });
    });
    return lease.settle(runId, stdout);
  } catch (cause) {
    throw new Error(`QUARANTINE: synthetic job ${runId} closure unknown; reconcile before retry`, { cause });
  }
}
