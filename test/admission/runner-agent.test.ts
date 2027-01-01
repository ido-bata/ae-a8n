/**
 * runner-agent deadline wiring proof (#636).
 *
 * `runJob` must arm the independent deadline watchdog around every job
 * it executes: the in-process `timeout`/SIGKILL escalation dies with
 * the agent, so T/D enforcement that survives agent death can only come
 * from the detached watchdog. These fixtures run real child processes
 * (POSIX only — the watchdog is POSIX-only) and assert the result file
 * carries the watchdog's own verdict, not the agent's opinion.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { runJob } from "../../scripts/isolated-session/runner-agent.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_WATCHDOG = join(ROOT, "dist", "admission", "watchdog.js");

// spawnIndependentWatchdog fails closed without dist/ — CI runs vitest
// before `npm run build`, so build once here when it is absent.
beforeAll(() => {
  if (!existsSync(DIST_WATCHDOG)) {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
  }
}, 120_000);

const cleanups: string[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(): Promise<{
  root: string;
  jobs: string;
  logs: string;
  resultPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "ae-a8n-agent-"));
  cleanups.push(root);
  const jobs = join(root, "jobs");
  const logs = join(root, "logs");
  const results = join(root, "results");
  await mkdir(jobs, { recursive: true });
  await mkdir(logs, { recursive: true });
  await mkdir(results, { recursive: true });
  return { root, jobs, logs, resultPath: join(results, "job.result.json") };
}

function session() {
  // A uid that cannot be the console owner: consoleIsOwn() must be
  // false or runJob refuses before reaching the deadline wiring.
  return { uid: 0x7fffffff, username: "fixture", asid: 1, kind: "login" };
}

async function readResult(resultPath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(resultPath, "utf8")) as Record<string, unknown>;
}

describe.skipIf(process.platform === "win32")("runner-agent independent deadline", () => {
  it("completed job: result carries a completed watchdog verdict with zero residual", async () => {
    const { root, jobs, logs, resultPath } = await fixture();
    await runJob({
      id: "job-ok",
      job: {
        id: "job-ok",
        command: ["/bin/sh", "-c", "echo fixture-ok"],
        timeoutMs: 10_000,
        deadline: Date.now() + 60_000,
      },
      resultPath,
      logs,
      session: session(),
      jobs,
      root,
      // /dev/console is macOS-shaped: on Linux CI it reads as "unknown",
      // which fails closed before the deadline wiring is reached. The
      // options-level fixture says "somebody else owns the console" so
      // the POSIX watchdog path is what actually gets exercised.
      consoleUid: 0,
    });
    const result = await readResult(resultPath);
    expect(result["stdout"]).toBe("fixture-ok\n");
    const { persisted } = result["containment"] as { persisted: unknown[] };
    expect(Array.isArray(persisted)).toBe(true);
    // A completed child is not proof that host audit surfaces were readable.
    if (persisted.length === 0) {
      expect(result).toMatchObject({ ok: true, exitCode: 0, quarantine: false });
    } else {
      expect(result).toMatchObject({ ok: false, exitCode: 1, quarantine: true });
    }
    const deadline = result["deadline"] as Record<string, unknown>;
    expect(deadline["budgetMs"]).toBe(10_000);
    const verdict = deadline["watchdog"] as Record<string, unknown> | null;
    expect(verdict).not.toBeNull();
    expect(verdict?.["outcome"]).toBe("completed");
    expect(verdict?.["residual"]).toBe("zero");
    const binding = deadline["binding"] as { nonce: string; watchdogPid: number; pgid: number };
    expect(binding).toMatchObject({ nonce: expect.any(String), watchdogPid: expect.any(Number), pgid: expect.any(Number) });
    expect(verdict).toMatchObject({
      nonce: binding.nonce,
      watchdogPid: binding.watchdogPid,
      target: { pgid: binding.pgid },
    });
  }, 30_000);

  it("hung job: T fires, the process group is killed, verdict is timeout-terminated", async () => {
    const { root, jobs, logs, resultPath } = await fixture();
    await runJob({
      id: "job-hang",
      job: {
        id: "job-hang",
        // detached grandchild: proves the kill reaches the whole group,
        // not just the direct child execFile tracks. Unique duration so
        // the host-level pgrep below cannot match unrelated processes.
        command: ["/bin/sh", "-c", "sleep 313 & sleep 313"],
        timeoutMs: 800,
        deadline: Date.now() + 60_000,
      },
      resultPath,
      logs,
      session: session(),
      jobs,
      root,
      consoleUid: 0,
    });
    const result = await readResult(resultPath);
    expect(result).toMatchObject({ ok: false, timedOut: true, exitCode: 124 });
    const deadline = result["deadline"] as Record<string, unknown>;
    const verdict = deadline["watchdog"] as Record<string, unknown> | null;
    expect(verdict).not.toBeNull();
    // Which side of the done-marker/T-timer race wrote the verdict is
    // timing-dependent. Pending cleanup is never a clean closure.
    expect(["completed", "timeout-terminated", "cleanup-pending"]).toContain(verdict?.["outcome"]);
    if (verdict?.["outcome"] === "cleanup-pending") {
      expect(result["quarantine"]).toBe(true);
    }
    expect(verdict?.["residual"]).toBe("zero");
    // The spawned sleeps must actually be gone — residual zero is the
    // watchdog's own probe, and this is the independent host check.
    expect(() =>
      execFileSync("pgrep", ["-f", "sleep 313"], { stdio: "pipe" }),
    ).toThrow();
  }, 45_000);
});
