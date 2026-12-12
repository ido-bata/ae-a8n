import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  UnprovenTargetError,
  type RunOptions,
  type TargetSpec,
} from "../../../src/platform/contract.js";
import { DirectoryChannel, type FileChannel } from "../../../src/platform/windows/session/channel.js";
import { signResult, type JobKey } from "../../../src/platform/windows/worker/auth.js";
import { decodeJobPayload } from "../../../src/platform/windows/worker/executor.js";
import {
  JOB_SCHEMA_VERSION,
  encodeResult,
  jobPaths,
  newJobId,
  sha256Hex,
  type AgentIdentity,
  type JobResult,
} from "../../../src/platform/windows/worker/job.js";
import { acquireRunLock, lockPath } from "../../../src/platform/windows/session/lock.js";
import { readRunManifest } from "../../../src/platform/windows/session/manifest.js";
import {
  PROBE_COMMANDS,
  type CommandRunner,
  type ProbeCommand,
} from "../../../src/platform/windows/session/probe.js";
import type { SubmitOptions } from "../../../src/platform/windows/worker/remote.js";
import {
  createSessionMarker,
  encodeSessionMarker,
  sessionMarkerPath,
  signSessionMarker,
} from "../../../src/platform/windows/session/marker.js";
import {
  WindowsAdapter,
  WindowsJobRefusedError,
  WindowsJobUnknownError,
  WindowsKeyNotConfiguredError,
  WindowsRunLockError,
  type SubmitFunction,
} from "../../../src/platform/windows/worker/runner.js";

const NOW = new Date("2026-11-10T12:00:00.000Z");
const RANDOM = new Uint8Array([1, 2, 3, 4]);
const RUN_ID = newJobId(NOW, RANDOM);
const JOB_ID = newJobId(NOW, new Uint8Array([9, 9, 9, 9]));
const INSTALL = "D:\\4_apps\\adobe\\Adobe After Effects 2026\\Support Files";
const KEY: JobKey = { keyId: "test-key", secret: new Uint8Array(32).fill(7) };

const AGENT: AgentIdentity = {
  id: "agent-1",
  host: "WIN-AE-01",
  user: "a8n",
  sessionId: 1,
  version: "0.1.0-alpha.1",
};

const MARKER_RANDOM = new Uint8Array(32).fill(7);

/** What the agent writes before it executes: a marker naming the run and job. */
async function writeMarker(
  files: FileChannel,
  runId: string,
  jobId = JOB_ID,
): Promise<void> {
  await files.writeAtomic(
    sessionMarkerPath(jobId),
    encodeSessionMarker(
      signSessionMarker(
        createSessionMarker({
          runId,
          jobId,
          agent: AGENT,
          now: () => NOW,
          random: () => MARKER_RANDOM,
        }),
        KEY,
      ),
    ),
  );
}

const TARGET: TargetSpec = {
  name: "win-ae",
  isolation: "remote-host",
  user: "a8n",
  host: "WIN-AE-01",
};

const RUN_OPTIONS: RunOptions = {
  timeoutMs: 5000,
  env: { A8N_RUN: "run-1" },
};

type HostFacts = {
  readonly os?: string;
  readonly sessionId?: string;
  readonly currentUser?: string;
  readonly consoleUser?: string;
  readonly installs?: string;
  readonly processes?: string;
  readonly targetUserExitCode?: number;
};

const BASE_FACTS: Required<HostFacts> = {
  os: "Microsoft Windows 11 Pro|10.0.26100",
  sessionId: "1",
  currentUser: "WIN-AE-01\\a8n",
  consoleUser: "WIN-AE-01\\a8n",
  installs: `${INSTALL}|26.5.0`,
  processes: "INFO: No tasks are running which match the specified criteria.\r\n",
  targetUserExitCode: 0,
};

function fakeProbe(overrides: HostFacts = {}): CommandRunner {
  const facts = { ...BASE_FACTS, ...overrides };
  return {
    run(command: ProbeCommand): Promise<{ stdout: string; stderr: string; exitCode: number }> {
      if (command.program === "tasklist.exe") {
        return Promise.resolve({ stdout: facts.processes, stderr: "", exitCode: 0 });
      }
      if (command.program === "net.exe") {
        return Promise.resolve({
          stdout: facts.targetUserExitCode === 0 ? "The command completed successfully." : "",
          stderr: "",
          exitCode: facts.targetUserExitCode,
        });
      }
      const script = command.args.at(-1);
      const stdout =
        script === PROBE_COMMANDS.os.args.at(-1)
          ? facts.os
          : script === PROBE_COMMANDS.sessionId.args.at(-1)
            ? facts.sessionId
            : script === PROBE_COMMANDS.currentUser.args.at(-1)
              ? facts.currentUser
              : script === PROBE_COMMANDS.consoleUser.args.at(-1)
                ? facts.consoleUser
                : script === PROBE_COMMANDS.installs.args.at(-1)
                  ? facts.installs
                  : "";
      return Promise.resolve({ stdout, stderr: "", exitCode: 0 });
    },
  };
}

function result(
  status: "ok" | "failed",
  message: string,
  exitCode: number | null = status === "ok" ? 0 : 1,
): JobResult {
  return signResult(
    {
      schemaVersion: JOB_SCHEMA_VERSION,
      jobId: JOB_ID,
      status,
      code: null,
      exitCode,
      message,
      payloadSha256: "a".repeat(64),
      agent: AGENT,
      startedAt: NOW.toISOString(),
      finishedAt: NOW.toISOString(),
    },
    KEY,
  );
}

const roots: string[] = [];

async function makeChannel(): Promise<DirectoryChannel> {
  const root = await mkdtemp(join(tmpdir(), "a8n-runner-"));
  roots.push(root);
  return new DirectoryChannel(root);
}

async function makeRunDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "a8n-runner-local-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Fixture = {
  readonly channel: DirectoryChannel;
  readonly adapter: WindowsAdapter;
  readonly submitCalls: SubmitOptions[];
};

async function fixture(options: {
  readonly probe?: CommandRunner;
  readonly submit?: SubmitFunction;
  readonly staleAfterMs?: number;
  /** Leave the channel key unconfigured, to prove the run refuses. */
  readonly withoutKey?: boolean;
}): Promise<Fixture> {
  const channel = await makeChannel();
  const runDirectory = await makeRunDirectory();
  const submitCalls: SubmitOptions[] = [];
  const submit: SubmitFunction = async (files, request) => {
    submitCalls.push(request);
    if (options.submit !== undefined) {
      return options.submit(files, request);
    }
    // The default submit stands in for the agent: it writes the session
    // marker first, then publishes the result, exactly as agent.ts does.
    await writeMarker(files, request.runId);
    const jobResult = result("ok", "exited with code 0");
    const bytes = encodeResult(jobResult);
    await files.writeAtomic(jobPaths(JOB_ID).result, bytes);
    return { status: "ok", jobId: JOB_ID, result: jobResult, resultSha256: sha256Hex(bytes) };
  };
  const adapter = new WindowsAdapter({
    channel,
    host: "WIN-AE-01",
    user: "a8n",
    agent: AGENT,
    ...(options.withoutKey === true ? {} : { key: KEY }),
    probe: options.probe ?? fakeProbe(),
    // The injected probe answers for WIN-AE-01: a fake host, not this machine.
    simulatedHostProbe: true,
    runDirectory,
    now: () => NOW,
    random: () => RANDOM,
    submit,
    ...(options.staleAfterMs === undefined ? {} : { staleAfterMs: options.staleAfterMs }),
  });
  return { channel, adapter, submitCalls };
}

describe("the Windows adapter", () => {
  it("maps only the capabilities it can prove", async () => {
    const { adapter } = await fixture({});
    const remote = await adapter.probe(TARGET);
    expect(remote.capabilities).toEqual({
      nonInterference: "by-construction",
      provesOwnership: false,
      provesDestination: true,
      guiRecovery: false,
      sessionIdentity: "host-and-user",
      quitsOnlyOwned: true,
      // #373: OS-level input helpers exist at implemented/automated-test
      // level; nothing claims verified delivery on a real host.
      input: expect.objectContaining({
        platform: "win32",
        sessionKind: "unknown",
        keyPosting: expect.objectContaining({
          support: "implemented",
          verification: "automated test",
          gate: "closed",
        }),
        osImeEndToEnd: expect.objectContaining({ gate: "needs-human" }),
      }),
    });
    // The script-invocation prerequisites Windows cannot prove are reported
    // as unproven warnings/info, not blockers and not a guessed pass.
    expect(remote.checks.map((check) => check.code).sort()).toEqual([
      "A8N-AE-007",
      "A8N-AE-008",
      "A8N-PERM-008",
    ]);
    expect(remote.checks.every((check) => check.severity !== "blocker")).toBe(true);

    const session = await adapter.probe({ ...TARGET, isolation: "session" });
    expect(session.capabilities.nonInterference).toBe("unproven");
    expect((await adapter.capabilities()).nonInterference).toBe("unproven");
  });

  it("refuses recovery for a remote host instead of reading this machine", async () => {
    // `recover` used to run the probe commands locally whatever the target
    // was. On a `--host` target that reports the controller's own `tasklist`
    // as if it were the host's — a false "AfterFX is not running" — and on a
    // non-Windows controller every command fails to start. With no channel to
    // the host there is no answer to give, so it refuses and says so.
    const calls: ProbeCommand[] = [];
    const localProbe: CommandRunner = {
      run(command: ProbeCommand) {
        calls.push(command);
        return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
      },
    };
    const adapter = new WindowsAdapter({
      host: "WIN-AE-01",
      user: "a8n",
      agent: AGENT,
      probe: localProbe,
      remote: {
        host: "WIN-AE-01",
        user: "a8n",
        channel: null,
        keyFile: null,
        agentId: null,
        configPath: join(await makeRunDirectory(), "hosts.json"),
      },
      runDirectory: await makeRunDirectory(),
      now: () => NOW,
      random: () => RANDOM,
    });
    const findings = await adapter.recover(await makeRunDirectory());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: "A8N-JOB-007", action: "refused" });
    expect(findings[0]?.detail).toContain("not read");
    expect(calls).toEqual([]);
  });

  it("runs one job, writes the manifest and local artifacts, and releases the lock", async () => {
    const { channel, adapter, submitCalls } = await fixture({});
    const session = await adapter.open(TARGET);
    expect(session.identity).toEqual({
      kind: "host-and-user",
      user: "a8n",
      detail: { host: "WIN-AE-01", sessionId: 1 },
      proven: true,
    });
    await session.open();

    // The executor publishes these through the channel; the runner copies them
    // into its local run directory.
    await channel.writeAtomic(
      `${jobPaths(JOB_ID).resultDirectory}/stdout.log`,
      new TextEncoder().encode("out"),
    );
    await channel.writeAtomic(
      `${jobPaths(JOB_ID).resultDirectory}/stderr.log`,
      new TextEncoder().encode("err"),
    );

    const outcome = await session.run(["/bin/echo", "hi"], RUN_OPTIONS);
    expect(outcome.exitCode).toBe(0);
    expect(await readFileText(outcome.stdoutPath)).toBe("out");
    expect(await readFileText(outcome.stderrPath)).toBe("err");

    const request = submitCalls[0];
    expect(request).toMatchObject({
      runId: RUN_ID,
      timeoutMs: 5000,
      writer: { host: "WIN-AE-01", user: "a8n" },
    });
    const payload = decodeJobPayload(request?.payload ?? new Uint8Array());
    expect(payload).toMatchObject({
      ok: true,
      value: { argv: ["/bin/echo", "hi"], env: { A8N_RUN: "run-1" } },
    });

    const manifest = await readRunManifest(channel, RUN_ID, [KEY]);
    expect(manifest).toMatchObject({
      ok: true,
      value: {
        runId: RUN_ID,
        host: "WIN-AE-01",
        user: "a8n",
        sessionId: 1,
        agentId: AGENT.id,
        agentVersion: AGENT.version,
        agentVerified: true,
        aeVersion: "26.5.0",
        jobId: JOB_ID,
        outcome: "ok",
        destinationProof: "marker",
        ownershipProof: "unproven",
        // The fixture's result carries no artifact digests, so the run's
        // artifacts are honestly recorded as unproven, not verified.
        artifactProof: "unproven",
      },
    });
    if (manifest.ok) {
      expect(manifest.value.payloadSha256).toBe(
        sha256Hex(request?.payload ?? new Uint8Array()),
      );
      expect(manifest.value.resultSha256).toBe(sha256Hex(encodeResult(result("ok", "exited with code 0"))));
    }
    expect(await channel.read(lockPath(RUN_ID))).toBeNull();

    expect(await session.close()).toEqual({ closed: true, reason: null });
  });

  it("verifies the run's artifacts against the signed result's digests", async () => {
    const stdoutBytes = new TextEncoder().encode("verified-out\n");
    const stderrBytes = new TextEncoder().encode("");
    const { adapter, channel } = await fixture({
      submit: async (files, request) => {
        const jobResult = signResult(
          {
            schemaVersion: JOB_SCHEMA_VERSION,
            jobId: JOB_ID,
            status: "ok",
            code: null,
            exitCode: 0,
            message: "exited with code 0",
            payloadSha256: sha256Hex(request.payload),
            agent: AGENT,
            startedAt: NOW.toISOString(),
            finishedAt: NOW.toISOString(),
            artifacts: {
              "stdout.log": sha256Hex(stdoutBytes),
              "stderr.log": sha256Hex(stderrBytes),
            },
          },
          KEY,
        );
        const bytes = encodeResult(jobResult);
        const directory = jobPaths(JOB_ID).resultDirectory;
        await files.writeAtomic(`${directory}/stdout.log`, stdoutBytes);
        await files.writeAtomic(`${directory}/stderr.log`, stderrBytes);
        await files.writeAtomic(jobPaths(JOB_ID).result, bytes);
        return { status: "ok", jobId: JOB_ID, result: jobResult, resultSha256: sha256Hex(bytes) };
      },
    });
    const session = await adapter.open(TARGET);
    await session.open();
    const outcome = await session.run(["/bin/echo", "hi"], RUN_OPTIONS);
    expect(outcome.exitCode).toBe(0);
    expect(await readFileText(outcome.stdoutPath)).toBe("verified-out\n");
    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { outcome: "ok", artifactProof: "verified" },
    });
    await session.close();
  });

  it("refuses to copy artifacts rewritten after the result was signed", async () => {
    // The signed result names the real bytes; the channel holds a forgery.
    // The run's outcome is still recorded — the job did run — but the forged
    // output is never copied into the run's artifacts.
    const { adapter, channel } = await fixture({
      submit: async (files, request) => {
        const jobResult = signResult(
          {
            schemaVersion: JOB_SCHEMA_VERSION,
            jobId: JOB_ID,
            status: "ok",
            code: null,
            exitCode: 0,
            message: "exited with code 0",
            payloadSha256: sha256Hex(request.payload),
            agent: AGENT,
            startedAt: NOW.toISOString(),
            finishedAt: NOW.toISOString(),
            artifacts: { "stdout.log": sha256Hex(new TextEncoder().encode("real-out\n")) },
          },
          KEY,
        );
        const bytes = encodeResult(jobResult);
        await files.writeAtomic(
          `${jobPaths(JOB_ID).resultDirectory}/stdout.log`,
          new TextEncoder().encode("forged-out\n"),
        );
        await files.writeAtomic(jobPaths(JOB_ID).result, bytes);
        return { status: "ok", jobId: JOB_ID, result: jobResult, resultSha256: sha256Hex(bytes) };
      },
    });
    const session = await adapter.open(TARGET);
    await session.open();
    await expect(session.run(["/bin/echo", "hi"], RUN_OPTIONS)).rejects.toThrow(
      "failed verification",
    );
    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { outcome: "ok", artifactProof: "unproven" },
    });
    expect(await channel.read(lockPath(RUN_ID))).toBeNull();
    await session.close();
  });

  it("returns the executor's exit code from a failed job", async () => {
    const { adapter, channel } = await fixture({
      submit: async (files) => {
        const jobResult = result("failed", "exited with code 7", 7);
        const bytes = encodeResult(jobResult);
        await files.writeAtomic(jobPaths(JOB_ID).result, bytes);
        return { status: "failed", jobId: JOB_ID, result: jobResult, resultSha256: sha256Hex(bytes) };
      },
    });
    const session = await adapter.open(TARGET);
    await session.open();
    const outcome = await session.run(["/bin/false"], RUN_OPTIONS);
    expect(outcome.exitCode).toBe(7);

    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { outcome: "failed" },
    });
  });

  it("throws a typed refusal with the agent's code and does not retry", async () => {
    let calls = 0;
    const { adapter, channel } = await fixture({
      submit: () => {
        calls += 1;
        return Promise.resolve({
          status: "refused",
          jobId: JOB_ID,
          code: "A8N-JOB-001",
          message: "the payload hash did not match",
          resultSha256: null,
        });
      },
    });
    const session = await adapter.open(TARGET);
    await session.open();

    const failure = session.run(["/bin/echo"], RUN_OPTIONS);
    await expect(failure).rejects.toBeInstanceOf(WindowsJobRefusedError);
    await expect(failure).rejects.toMatchObject({
      code: "A8N-JOB-001",
      jobId: JOB_ID,
    });
    expect(calls).toBe(1);
    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { outcome: "refused" },
    });
    expect(await channel.read(lockPath(RUN_ID))).toBeNull();
  });

  it("throws unknown on a timeout, keeps the lock, and never re-sends", async () => {
    let calls = 0;
    const { adapter, channel } = await fixture({
      submit: () => {
        calls += 1;
        return Promise.resolve({
          status: "unknown",
          jobId: JOB_ID,
          code: "A8N-AE-004",
          message: "no result after 5000ms; the job was left in place",
          resultSha256: null,
          evidence: { polls: 20, absent: 20, failed: 0, lastError: null, slowestReadMs: 2 },
          lateResult: null,
        });
      },
    });
    const session = await adapter.open(TARGET);
    await session.open();

    const failure = session.run(["/bin/sleep", "30"], RUN_OPTIONS);
    await expect(failure).rejects.toBeInstanceOf(WindowsJobUnknownError);
    await expect(failure).rejects.toMatchObject({ code: "A8N-AE-004", jobId: JOB_ID });
    expect(calls).toBe(1);
    // No result was published, so the manifest must say null rather than
    // hashing an empty byte string and looking like a real result.
    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { outcome: "unknown", resultSha256: null },
    });
    // The job may still be running, so the run's lock stays until close().
    expect(await channel.read(lockPath(RUN_ID))).not.toBeNull();
    // No marker was written, so the destination is unproven and nothing may be
    // acted on; close reports that instead of pretending it closed a session.
    const closed = await session.close();
    expect(closed.closed).toBe(false);
    expect(closed.reason).toContain("A8N-AE-002");
    expect(closed.reason).toContain("nothing was quit");
    expect(await channel.read(lockPath(RUN_ID))).toBeNull();
  });

  it("releases the run's lock when the run throws before it has an outcome", async () => {
    // Finding 66: only the unknown outcome may keep the lock. A publish that
    // throws leaves no outcome for a later close() (or anyone else) to act on,
    // so its lock must not outlive the throw.
    const { adapter, channel } = await fixture({
      submit: () => Promise.reject(new Error("the channel root disappeared")),
    });
    const session = await adapter.open(TARGET);
    await session.open();

    await expect(session.run(["/bin/echo"], RUN_OPTIONS)).rejects.toThrow(
      "the channel root disappeared",
    );
    expect(await channel.read(lockPath(RUN_ID))).toBeNull();
  });

  it("does not act on a marker that names another run, and says so", async () => {
    const { adapter, channel } = await fixture({
      submit: async (files) => {
        // A marker from some other run was delivered here. It must never be
        // accepted as this run's destination.
        await writeMarker(files, "20261110T120000Z-deadbeef");
        const jobResult = result("ok", "exited with code 0");
        await files.writeAtomic(jobPaths(JOB_ID).result, encodeResult(jobResult));
        return { status: "ok", jobId: JOB_ID, result: jobResult, resultSha256: "b".repeat(64) };
      },
    });
    const session = await adapter.open(TARGET);
    await session.open();
    await session.run(["/bin/echo"], RUN_OPTIONS);

    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { outcome: "ok", destinationProof: "unproven", ownershipProof: "unproven" },
    });
    const closed = await session.close();
    expect(closed.closed).toBe(false);
    expect(closed.reason).toContain("A8N-AE-002");
    expect(closed.reason).toContain("names run");
    expect(closed.reason).toContain("nothing was quit");
    // The lock is this run's own bookkeeping, not an AE process.
    expect(await channel.read(lockPath(RUN_ID))).toBeNull();
  });

  it("refuses before sending anything when no channel key is configured", async () => {
    const { adapter, channel, submitCalls } = await fixture({ withoutKey: true });
    const session = await adapter.open(TARGET);
    await session.open();

    await expect(session.run(["/bin/echo"], RUN_OPTIONS)).rejects.toBeInstanceOf(
      WindowsKeyNotConfiguredError,
    );
    expect(submitCalls).toEqual([]);
    expect(await channel.listDirectories("locks")).toEqual([]);
    expect(await channel.listDirectories("runs")).toEqual([]);
  });

  it("refuses before writing anything when the identity is unproven", async () => {
    const { adapter, channel, submitCalls } = await fixture({
      probe: fakeProbe({ processes: '"AfterFX.exe","8028","Console","1","1,234 K"\r\n' }),
    });
    const session = await adapter.open(TARGET);
    expect(session.identity.proven).toBe(false);
    await session.open();

    await expect(session.run(["/bin/echo"], RUN_OPTIONS)).rejects.toBeInstanceOf(
      UnprovenTargetError,
    );
    expect(submitCalls).toEqual([]);
    expect(await channel.listDirectories("locks")).toEqual([]);
    expect(await channel.listDirectories("runs")).toEqual([]);
  });

  it("refuses a fresh lock held by another run without overwriting it", async () => {
    const { adapter, channel, submitCalls } = await fixture({});
    await acquireRunLock(channel, {
      runId: RUN_ID,
      owner: { host: "OTHER", user: "someone" },
      now: () => NOW,
    });
    const before = await channel.read(lockPath(RUN_ID));
    const session = await adapter.open(TARGET);
    await session.open();

    const failure = session.run(["/bin/echo"], RUN_OPTIONS);
    await expect(failure).rejects.toBeInstanceOf(WindowsRunLockError);
    await expect(failure).rejects.toMatchObject({ code: "A8N-JOB-002", state: "busy" });
    expect(submitCalls).toEqual([]);
    expect(await channel.read(lockPath(RUN_ID))).toEqual(before);
  });

  it("reports a stale lock and leaves it in place", async () => {
    const { adapter, channel, submitCalls } = await fixture({});
    const stale = {
      schemaVersion: "1.0",
      runId: RUN_ID,
      owner: { host: "OLD", user: "old-run" },
      acquiredAt: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(),
    };
    await channel.writeAtomic(
      lockPath(RUN_ID),
      new TextEncoder().encode(JSON.stringify(stale)),
    );
    const before = await channel.read(lockPath(RUN_ID));
    const session = await adapter.open(TARGET);
    await session.open();

    await expect(session.run(["/bin/echo"], RUN_OPTIONS)).rejects.toMatchObject({
      code: "A8N-JOB-002",
      state: "stale",
    });
    await expect(session.run(["/bin/echo"], RUN_OPTIONS)).rejects.toThrow(
      `run lock ${RUN_ID} is stale`,
    );
    expect(submitCalls).toEqual([]);
    expect(await channel.read(lockPath(RUN_ID))).toEqual(before);
  });

  it("records a null AE version when the probe cannot prove one", async () => {
    const { adapter, channel } = await fixture({
      probe: fakeProbe({ installs: `${INSTALL}|26.0\r\n${INSTALL}|26.5\r\n` }),
    });
    const session = await adapter.open(TARGET);
    await session.open();
    await session.run(["/bin/echo"], RUN_OPTIONS);
    expect(await readRunManifest(channel, RUN_ID, [KEY])).toMatchObject({
      ok: true,
      value: { aeVersion: null },
    });
  });
});

async function readFileText(path: string): Promise<string> {
  return readFile(path, "utf8");
}
