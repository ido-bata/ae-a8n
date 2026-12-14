import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DirectoryChannel, UnsupportedChannelPathError } from "../../../src/platform/windows/session/channel.js";
import { signJob, signResult, verifyJobAuth, verifyResultAuth, type JobKey, type UnsignedJobResult } from "../../../src/platform/windows/worker/auth.js";
import {
  JOB_SCHEMA_VERSION,
  decodeJob,
  decodeResult,
  encodeJob,
  encodeResult,
  isJobId,
  jobPaths,
  newJobId,
  sha256Hex,
  validateJob,
  type Job,
} from "../../../src/platform/windows/worker/job.js";

const NOW = new Date("2026-11-10T12:00:00.000Z");
const PAYLOAD = new TextEncoder().encode('{"command":"echo hi"}\n');
const KEY: JobKey = { keyId: "test-key", secret: new Uint8Array(32).fill(7) };

function validJob(overrides: Partial<Omit<Job, "auth">> = {}): Job {
  return signJob(
    {
      schemaVersion: JOB_SCHEMA_VERSION,
      jobId: newJobId(NOW, new Uint8Array([1, 2, 3, 4])),
      runId: "20261110T120000Z-run00001",
      createdAt: NOW.toISOString(),
      payloadSha256: sha256Hex(PAYLOAD),
      payloadFile: "payload.json",
      writer: { host: "controller", user: "tester" },
      ...overrides,
    },
    KEY,
  );
}

const roots: string[] = [];

async function channel(): Promise<DirectoryChannel> {
  const root = await mkdtemp(join(tmpdir(), "a8n-channel-"));
  roots.push(root);
  return new DirectoryChannel(root);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("job identifiers", () => {
  it("are sortable and match the accepted form", () => {
    const id = newJobId(NOW, new Uint8Array([0xab, 0xcd, 0xef, 0x01]));
    expect(id).toBe("20261110T120000Z-abcdef01");
    expect(isJobId(id)).toBe(true);
  });

  it("reject a free-form name", () => {
    expect(isJobId("../../etc/passwd")).toBe(false);
    expect(isJobId("2026-11-10-abc")).toBe(false);
  });

  it("place every path under the channel root", () => {
    const paths = jobPaths("20261110T120000Z-abcdef01");
    expect(paths.manifest).toBe("jobs/20261110T120000Z-abcdef01/job.json");
    expect(paths.payload("payload.json")).toBe("jobs/20261110T120000Z-abcdef01/payload.json");
    expect(paths.claim).toBe("claims/20261110T120000Z-abcdef01.json");
    expect(paths.result).toBe("results/20261110T120000Z-abcdef01/result.json");
  });
});

describe("the job manifest", () => {
  it("round-trips", () => {
    const job = validJob();
    const decoded = decodeJob(encodeJob(job));
    expect(decoded).toEqual({ ok: true, value: job });
  });

  it("rejects an unknown schema version", () => {
    const bytes = encodeJob({ ...validJob(), schemaVersion: "2.0" as typeof JOB_SCHEMA_VERSION });
    expect(decodeJob(bytes)).toMatchObject({ ok: false });
  });

  it("rejects a payload file that is a path", () => {
    const bytes = encodeJob(validJob({ payloadFile: "../payload.json" }));
    expect(decodeJob(bytes)).toEqual({
      ok: false,
      detail: 'payloadFile "../payload.json" is a path, not a file name',
    });
  });

  it("rejects a malformed job id and hash", () => {
    expect(decodeJob(encodeJob(validJob({ jobId: "abc" }))).ok).toBe(false);
    expect(decodeJob(encodeJob(validJob({ payloadSha256: "nope" }))).ok).toBe(false);
  });

  it("requires a run id the agent can name without guessing", () => {
    const missing = encodeJob(validJob());
    const withoutRunId = JSON.parse(Buffer.from(missing).toString("utf-8")) as Record<string, unknown>;
    delete withoutRunId["runId"];
    expect(decodeJob(new TextEncoder().encode(JSON.stringify(withoutRunId)))).toEqual({
      ok: false,
      detail: "job.json is missing a required field",
    });
    expect(decodeJob(encodeJob(validJob({ runId: "../escape" })))).toMatchObject({ ok: false });
  });

  it("rejects invalid JSON", () => {
    expect(decodeJob(new TextEncoder().encode("{"))).toEqual({
      ok: false,
      detail: "job.json is not valid JSON",
    });
  });

  it("rejects a field this version does not know", () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...validJob(), role: "admin" }),
    );
    expect(decodeJob(bytes)).toEqual({ ok: false, detail: 'unknown job field "role"' });
  });

  it("rejects a manifest without a signature", () => {
    const { auth: _auth, ...unsigned } = validJob();
    expect(decodeJob(new TextEncoder().encode(JSON.stringify(unsigned)))).toEqual({
      ok: false,
      detail: "auth is missing",
    });
  });

  it("rejects a manifest above the size limit before parsing it", () => {
    const bytes = new Uint8Array(70 * 1024);
    bytes.fill(0x20);
    expect(decodeJob(bytes)).toMatchObject({ ok: false });
  });
});

describe("the decision to execute a job", () => {
  const base = () => ({
    directoryJobId: validJob().jobId,
    job: validJob(),
    payload: PAYLOAD,
    now: NOW,
  });

  it("accepts a fresh, intact job", () => {
    expect(validateJob(base())).toEqual({ ok: true });
  });

  it("rejects a job that sits in another job's directory", () => {
    expect(validateJob({ ...base(), directoryJobId: "20261110T120000Z-00000000" })).toMatchObject({
      ok: false,
      code: "A8N-JOB-001",
    });
  });

  it("rejects a payload that does not match its hash", () => {
    const outcome = validateJob({ ...base(), payload: new TextEncoder().encode("{}") });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.detail).toContain("does not match");
    }
  });

  it("rejects a job older than the limit, as a possible replay", () => {
    const later = new Date(NOW.getTime() + 11 * 60 * 1000);
    const outcome = validateJob({ ...base(), now: later });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.detail).toContain("replay");
    }
  });

  it("tolerates a small clock difference, not a large one", () => {
    const slightlyAhead = new Date(NOW.getTime() - 60 * 1000);
    expect(validateJob({ ...base(), now: slightlyAhead })).toEqual({ ok: true });
    const farAhead = new Date(NOW.getTime() - 60 * 60 * 1000);
    expect(validateJob({ ...base(), now: farAhead })).toMatchObject({ ok: false });
  });

  it("rejects an unparseable creation time", () => {
    expect(validateJob({ ...base(), job: validJob({ createdAt: "yesterday" }) })).toMatchObject({
      ok: false,
    });
  });

  it("round-trips a signed target and deadline (T095, T097)", () => {
    const job = validJob({
      target: { id: "agent-1", host: "WIN-AE-01", user: "a8n" },
      deadline: "2026-11-10T12:05:00.000Z",
    });
    const decoded = decodeJob(encodeJob(job));
    expect(decoded).toEqual({ ok: true, value: job });
    // The signature covers them: retargeting without the key breaks verification.
    expect(verifyJobAuth(job, [KEY])).toEqual({ ok: true });
    const retargeted = validJob({
      target: { id: "agent-2", host: "WIN-AE-01", user: "a8n" },
    });
    expect(verifyJobAuth(retargeted, [KEY])).toEqual({ ok: true });
    const tampered = JSON.parse(Buffer.from(encodeJob(job)).toString("utf-8")) as {
      target: { id: string };
    };
    tampered.target.id = "agent-2";
    const retampered = decodeJob(new TextEncoder().encode(JSON.stringify(tampered)));
    expect(retampered.ok).toBe(true);
    if (retampered.ok) {
      expect(verifyJobAuth(retampered.value, [KEY]).ok).toBe(false);
    }
  });

  it("rejects a malformed target or deadline", () => {
    const bad = (field: string) =>
      decodeJob(
        new TextEncoder().encode(
          JSON.stringify({ ...JSON.parse(Buffer.from(encodeJob(validJob())).toString("utf-8")), [field]: { bad: true } }),
        ),
      );
    expect(bad("target").ok).toBe(false);
    const noUser = JSON.parse(Buffer.from(encodeJob(validJob())).toString("utf-8")) as Record<string, unknown>;
    noUser["target"] = { id: "a", host: "h" };
    expect(decodeJob(new TextEncoder().encode(JSON.stringify(noUser))).ok).toBe(false);
    const badDeadline = JSON.parse(Buffer.from(encodeJob(validJob())).toString("utf-8")) as Record<string, unknown>;
    badDeadline["deadline"] = "soon";
    expect(decodeJob(new TextEncoder().encode(JSON.stringify(badDeadline))).ok).toBe(false);
  });

  it("rejects a job whose controller deadline has passed, inside the age window", () => {
    // T097: `recover --force` can re-enable a job that is still young; the
    // signed deadline is what stops it running after the controller gave up.
    const job = validJob({ deadline: new Date(NOW.getTime() + 60_000).toISOString() });
    const outcome = validateJob({ ...base(), job, now: new Date(NOW.getTime() + 61_000) });
    expect(outcome).toMatchObject({ ok: false, code: "A8N-JOB-001" });
    if (!outcome.ok) {
      expect(outcome.detail).toContain("deadline");
    }
    // A deadline still ahead does not refuse.
    expect(validateJob({ ...base(), job, now: NOW })).toEqual({ ok: true });
    // No deadline keeps the old behaviour.
    expect(validateJob(base())).toEqual({ ok: true });
  });
});

describe("the result file", () => {
  const unsignedResult = (): UnsignedJobResult => ({
    schemaVersion: JOB_SCHEMA_VERSION,
    jobId: newJobId(NOW, new Uint8Array([1, 2, 3, 4])),
    status: "ok",
    code: null,
    exitCode: 0,
    message: "done",
    payloadSha256: sha256Hex(PAYLOAD),
    agent: { id: "agent-1", host: "WIN", user: "tester", sessionId: 1, version: "0.1.0" },
    startedAt: NOW.toISOString(),
    finishedAt: NOW.toISOString(),
  });
  const result = signResult(unsignedResult(), KEY);

  it("round-trips", () => {
    expect(decodeResult(encodeResult(result))).toEqual({ ok: true, value: result });
  });

  it("rejects an unknown status and an incomplete agent", () => {
    expect(decodeResult(new TextEncoder().encode(JSON.stringify({ ...result, status: "maybe" }))).ok).toBe(false);
    expect(
      decodeResult(new TextEncoder().encode(JSON.stringify({ ...result, agent: { id: "a" } }))).ok,
    ).toBe(false);
  });

  it("rejects a field this version does not know", () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...result, trusted: true }));
    expect(decodeResult(bytes)).toEqual({ ok: false, detail: 'unknown result field "trusted"' });
  });

  it("rejects timestamps that are not dates, and an inverted interval", () => {
    expect(
      decodeResult(new TextEncoder().encode(JSON.stringify({ ...result, startedAt: "not-a-date" }))).ok,
    ).toBe(false);
    expect(
      decodeResult(
        new TextEncoder().encode(
          JSON.stringify({ ...result, finishedAt: "2026-11-10T11:59:59.000Z" }),
        ),
      ).ok,
    ).toBe(false);
  });

  it("refuses an ok result that did not exit 0", () => {
    expect(
      decodeResult(new TextEncoder().encode(JSON.stringify({ ...result, exitCode: 1 }))).ok,
    ).toBe(false);
  });

  it("round-trips artifact digests the signature covers", () => {
    const artifacts = { "stdout.log": "a".repeat(64), "logs/detail.txt": "b".repeat(64) };
    const signed = signResult({ ...unsignedResult(), artifacts }, KEY);
    expect(decodeResult(encodeResult(signed))).toEqual({ ok: true, value: signed });
    // The map is inside the signed subset: rewriting a digest breaks the
    // signature even though the document still decodes.
    const tampered = {
      ...signed,
      artifacts: { "stdout.log": "c".repeat(64) },
    };
    expect(verifyResultAuth(tampered, [KEY]).ok).toBe(false);
    // Key order in the map does not change the signature's meaning.
    const reordered = signResult(
      { ...unsignedResult(), artifacts: { "logs/detail.txt": "b".repeat(64), "stdout.log": "a".repeat(64) } },
      KEY,
    );
    expect(verifyResultAuth(reordered, [KEY])).toEqual({ ok: true });
  });

  it("rejects a malformed artifact map", () => {
    const bad: readonly unknown[] = [
      "not-an-object",
      { "../escape.txt": "a".repeat(64) },
      { "/absolute.txt": "a".repeat(64) },
      { "back\\slash.txt": "a".repeat(64) },
      { "trailing/": "a".repeat(64) },
      { "control\tname.txt": "a".repeat(64) },
      { "fine.txt": "not-a-digest" },
      { "fine.txt": 42 },
    ];
    for (const artifacts of bad) {
      const bytes = new TextEncoder().encode(JSON.stringify({ ...result, artifacts }));
      expect(decodeResult(bytes).ok, JSON.stringify(artifacts)).toBe(false);
    }
  });
});

describe("the directory channel", () => {
  it("publishes a file and overwrites it", async () => {
    const files = await channel();
    await files.writeAtomic("a/b.json", new TextEncoder().encode("first"));
    expect(new TextDecoder().decode((await files.read("a/b.json")) ?? new Uint8Array())).toBe("first");
    await files.writeAtomic("a/b.json", new TextEncoder().encode("second"));
    expect(new TextDecoder().decode((await files.read("a/b.json")) ?? new Uint8Array())).toBe("second");
    expect(await files.list("a")).toEqual(["b.json"]);
  });

  it("reports a missing file and an empty directory as absent, not as an error", async () => {
    const files = await channel();
    expect(await files.read("nope.json")).toBeNull();
    expect(await files.list("nope")).toEqual([]);
  });

  it("claims a job exactly once", async () => {
    const files = await channel();
    expect(await files.createExclusive("claims/j.json", new TextEncoder().encode("a"))).toBe(true);
    expect(await files.createExclusive("claims/j.json", new TextEncoder().encode("b"))).toBe(false);
    expect(new TextDecoder().decode((await files.read("claims/j.json")) ?? new Uint8Array())).toBe("a");
  });

  it("refuses to leave the root", async () => {
    const files = await channel();
    await expect(files.read("../escape")).rejects.toBeInstanceOf(UnsupportedChannelPathError);
    await expect(files.writeAtomic("/etc/passwd", new Uint8Array())).rejects.toBeInstanceOf(
      UnsupportedChannelPathError,
    );
    await expect(files.list("a/../../b")).rejects.toBeInstanceOf(UnsupportedChannelPathError);
  });

  it("removes a file that is there and ignores one that is not", async () => {
    const files = await channel();
    await files.writeAtomic("x.json", new Uint8Array());
    await files.remove("x.json");
    await files.remove("x.json");
    expect(await files.read("x.json")).toBeNull();
  });
});
