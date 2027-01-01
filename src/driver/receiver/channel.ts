/**
 * The in-AE receiver file channel (Issue #728).
 *
 * Layout under the channel root (default `~/.ae-a8n/receiver`):
 *
 *   channel.json                    {v:1, channel, token, generation, createdAt, revoked?}  0600
 *   lease.json                      cross-process channel lease        0600
 *   ledger.json                     unresolved-job ledger             0600
 *   state.json                      plug-in heartbeat        0600
 *   inbox/<requestId>.job.json      one job per request      0600, atomic publish
 *   outbox/<requestId>.state.json   plug-in claim/verdict    0600, atomic publish (plug-in side)
 *
 * Privacy contract matches the native channel: the root and its
 * subdirectories are owner-only (`mode & 077 == 0`, no symlinks) on
 * POSIX; Windows uses the same icacls verdicts. The plug-in refuses
 * to claim anything when the contract does not hold.
 *
 * The token is the channel's shared secret with the plug-in: it is
 * written into channel.json and echoed into every job and the
 * heartbeat, and it rotates on every `prepare`. A job stamped with a
 * stale token is refused, which is what makes session revocation
 * effective without touching the plug-in.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

import { errorMessage } from "../../errors.js";
import {
  channelAclVerdict,
  icaclsCommand,
  keyFileAclVerdict,
  ownerQualifiers,
  parseIcacls,
} from "../../platform/windows/acl.js";
import { HostUnavailableError } from "../core.js";
import { writeOrStorageError } from "../../platform/storage-diagnostic.js";

export const RECEIVER_CHANNEL_VERSION = 1;
export const RECEIVER_JOB_SUFFIX = ".job.json";
export const RECEIVER_STATE_SUFFIX = ".state.json";

const TOKEN_RE = /^[0-9a-f]{64}$/;
const CHANNEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function defaultReceiverChannelDir(home: string = homedir()): string {
  return join(home, ".ae-a8n", "receiver");
}

export type ReceiverChannelTarget = {
  /** The After Effects pid this channel is bound to (#746). */
  readonly pid: number;
  /** Process start time, ms since the epoch (`ps` second resolution). */
  readonly startedAt: number;
  /**
   * Windows: the canonical kernel creation identity — unix epoch
   * microseconds as a decimal string, exactly what
   * `windowsProcesses().identity` reports and what the plug-in
   * recomputes from `GetProcessTimes` (#761). When present the
   * plug-in requires an exact match, which is stronger than the
   * startedAt tolerance: a recycled pid can never satisfy it.
   */
  readonly identity?: string;
};

export type ReceiverChannelMeta = {
  readonly v: number;
  readonly channel: string;
  readonly token: string;
  readonly generation: number;
  readonly createdAt: number;
  readonly revoked?: boolean;
  /**
   * The single After Effects process allowed to activate on this
   * channel (#746). Absent means NO process may claim: an unbound
   * channel is inert by contract, which is what keeps a plug-in in an
   * unrelated After Effects — another version, another instance, or a
   * general launch with no channel env — from ever heartbeating or
   * claiming jobs. Written by `bindReceiverChannelTarget` once the
   * driver has proven which process it intends to drive.
   */
  readonly target?: ReceiverChannelTarget;
};

export type PreparedReceiverChannel = {
  readonly root: string;
  readonly inbox: string;
  readonly outbox: string;
  readonly channel: string;
  readonly token: string;
  readonly generation: number;
  /** Nonce identifying this session's lease on the channel root (#740). */
  readonly leaseNonce: string;
};

export type ReceiverHeartbeat = {
  readonly v: number;
  readonly kind: string;
  readonly protocol: number;
  readonly instance: string;
  readonly channel: string;
  readonly pluginId?: number;
  readonly aeVersion?: string;
  /** Plug-in build identity (#729); absent on pre-#729 binaries. */
  readonly pluginVersion?: string;
  readonly arch?: string;
  /** SHA-256 of the loaded executable, self-computed by the plug-in. */
  readonly buildSha256?: string;
  /**
   * The host After Effects pid the plug-in runs inside (#748), written
   * by the plug-in as `getpid()`. The owned-instance watchdog uses it
   * as launch-provenance proof: only a process that loaded the plug-in
   * through this session's private channel can report it.
   */
  readonly pid?: number;
  readonly activatedAt?: number;
  readonly lastTick: number;
  readonly pollMs?: number;
};

/**
 * The artifact manifest `receiver/build.sh` emits next to the built
 * plug-in (#729). It binds os/arch/protocol/version to the executable
 * digest the plug-in re-computes into its heartbeat — the Node side
 * refuses to operate a receiver that cannot prove it is this artifact.
 */
export type ReceiverArtifactManifest = {
  readonly v: number;
  readonly name: string;
  readonly os: string;
  readonly arch: string;
  readonly pluginVersion: string;
  readonly buildId?: string;
  readonly protocol: number;
  readonly executableSha256: string;
  readonly builtAt?: number;
};

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * The canonical os/arch identity the receiver contract speaks (#761).
 * The artifact manifest and the plug-in heartbeat use build
 * vocabulary (`"windows"`, `"x86_64"`); the Node runtime uses process
 * vocabulary (`"win32"`, `"x64"`). This table is the ONE mapping
 * between them — `#assertArtifact`, `attestation()` and any future
 * platform check must go through it rather than comparing raw
 * strings. A platform/arch pair outside the table is unqualified:
 * callers refuse rather than guess (Windows ARM64 has no measured
 * plug-in, so nothing here declares it usable).
 */
export type ReceiverRuntimePlatform = {
  readonly os: "darwin" | "windows";
  readonly arch: "arm64" | "x86_64";
};

export function receiverRuntimePlatform(
  platform: NodeJS.Platform,
  arch: string,
): ReceiverRuntimePlatform | null {
  if (platform === "darwin") {
    if (arch === "arm64") return { os: "darwin", arch: "arm64" };
    if (arch === "x64") return { os: "darwin", arch: "x86_64" };
    return null;
  }
  if (platform === "win32") {
    // Only x86_64 has a measured Windows plug-in (#760); ARM64 has no
    // build or real-host evidence, so it stays unqualified.
    if (arch === "x64") return { os: "windows", arch: "x86_64" };
    return null;
  }
  return null;
}

/** Read and validate an artifact manifest; throws on missing/malformed. */
export function readReceiverArtifactManifest(path: string): ReceiverArtifactManifest {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch (error) {
    throw new HostUnavailableError(
      `cannot read the receiver artifact manifest at ${path}: ${errorMessage(error)}`,
    );
  }
  if (
    raw.v !== 1 ||
    raw.name !== "A8NReceiver" ||
    typeof raw.os !== "string" ||
    typeof raw.arch !== "string" ||
    typeof raw.pluginVersion !== "string" ||
    raw.pluginVersion.length === 0 ||
    raw.protocol !== 1 ||
    typeof raw.executableSha256 !== "string" ||
    !SHA256_RE.test(raw.executableSha256)
  ) {
    throw new HostUnavailableError(`invalid receiver artifact manifest at ${path}`);
  }
  return raw as unknown as ReceiverArtifactManifest;
}

export type ReceiverJobState =
  | "claimed"
  | "done"
  | "refused"
  | "expired"
  | (string & {});

/** The plug-in's terminal verdicts (#740): anything else is not a verdict. */
export const RECEIVER_JOB_TERMINAL_STATES: readonly string[] = [
  "done",
  "refused",
  "expired",
];

export function isReceiverJobTerminal(state: string): boolean {
  return RECEIVER_JOB_TERMINAL_STATES.includes(state);
}

export type ReceiverJobStatus = {
  readonly v: number;
  readonly id: string;
  readonly state: ReceiverJobState;
  readonly reason?: string;
  readonly at: number;
  readonly executeErr?: number;
  /** Channel the verdict was written under (#740); absent on older plug-ins. */
  readonly channel?: string;
};

function privatePath(path: string, what: string, kind: "dir" | "file"): void {
  const info = lstatSync(path);
  const shapeOk = kind === "file" ? info.isFile() : info.isDirectory();
  if (!shapeOk || info.isSymbolicLink()) {
    throw new HostUnavailableError(
      `${what} must be a real ${kind === "file" ? "file" : "directory"}, not a symlink: ${path}`,
    );
  }
  if (process.platform === "win32") {
    checkWindowsAcl(path, kind === "file");
    return;
  }
  if ((info.mode & 0o077) !== 0) {
    throw new HostUnavailableError(
      `${what} is accessible to group/other (${(info.mode & 0o777).toString(8)}); ` +
        `the receiver channel must be private — chmod 700 ${path}`,
    );
  }
}

/**
 * icacls verdict cache (#761 audit): the ACL of a path does not change
 * between heartbeat polls, and every read of state.json/channel.json
 * used to spawn icacls synchronously — a ~100 ms event-loop stall per
 * poll that starves caller timers. Verdicts are cached per path; the
 * plug-in independently re-verifies the same contract in C++ before
 * every claim, so a bounded Node-side cache does not weaken the gate.
 * Infrastructure failures (icacls missing/hung) cache briefly so a
 * sick icacls cannot stall every read.
 */
const WINDOWS_ACL_CACHE_MS = 30_000;
const WINDOWS_ACL_ERROR_CACHE_MS = 5_000;
const WINDOWS_ACL_CACHE_MAX = 256;
const windowsAclCache = new Map<
  string,
  { readonly ok: boolean; readonly detail?: string; readonly error?: string; readonly until: number }
>();

function cachedAclVerdict(
  key: string,
  compute: () => { ok: boolean; detail?: string },
): { ok: boolean; detail?: string } {
  const now = Date.now();
  const hit = windowsAclCache.get(key);
  if (hit !== undefined && hit.until > now) {
    if (hit.error !== undefined) {
      throw new HostUnavailableError(hit.error);
    }
    return { ok: hit.ok, ...(hit.detail === undefined ? {} : { detail: hit.detail }) };
  }
  let verdict: { ok: boolean; detail?: string };
  try {
    verdict = compute();
  } catch (error) {
    if (error instanceof HostUnavailableError) {
      if (windowsAclCache.size >= WINDOWS_ACL_CACHE_MAX) windowsAclCache.clear();
      windowsAclCache.set(key, {
        ok: false,
        error: error.message,
        until: now + WINDOWS_ACL_ERROR_CACHE_MS,
      });
    }
    throw error;
  }
  if (windowsAclCache.size >= WINDOWS_ACL_CACHE_MAX) windowsAclCache.clear();
  windowsAclCache.set(key, { ...verdict, until: now + WINDOWS_ACL_CACHE_MS });
  return verdict;
}

/** Same icacls verdicts the in-AE dispatcher channel uses (#127). */
function checkWindowsAcl(path: string, file: boolean): void {
  const verdict = cachedAclVerdict(`${file ? "f" : "d"}:${path}`, () => {
    let output: string;
    try {
      output = execFileSync(icaclsCommand(path)[0] as string, [path], {
        encoding: "utf-8",
        timeout: 15_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      throw new HostUnavailableError(
        `cannot verify the Windows ACL of ${path}: ${errorMessage(error)}; ` +
          "the receiver channel is refused rather than assumed private",
      );
    }
    const entries = parseIcacls(output, path);
    if (entries === null) {
      throw new HostUnavailableError(`cannot parse the icacls output for ${path}`);
    }
    let username: string | null = null;
    try {
      username = userInfo().username;
    } catch {
      username = null;
    }
    const v = file
      ? keyFileAclVerdict(entries, username, ownerQualifiers())
      : channelAclVerdict(entries, username === null ? null : [username], ownerQualifiers());
    return v.ok ? { ok: true } : { ok: false, detail: v.detail };
  });
  if (!verdict.ok) {
    throw new HostUnavailableError(`receiver channel refused: ${verdict.detail}`);
  }
}

function ensurePrivateDir(path: string, what: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  privatePath(path, what, "dir");
  if (process.platform !== "win32") {
    chmodSync(path, 0o700);
  }
}

function writePrivateFile(path: string, body: string): void {
  const part = `${path}.part`;
  writeOrStorageError(
    path,
    () => {
      writeFileSync(part, body, { mode: 0o600 });
      rmSync(path, { force: true });
      renameSync(part, path);
    },
    Buffer.byteLength(body, "utf-8"),
  );
  if (process.platform !== "win32") {
    chmodSync(path, 0o600);
  }
}

function readChannelMeta(path: string): ReceiverChannelMeta | null {
  if (!existsSync(path)) {
    return null;
  }
  privatePath(path, "the receiver channel metadata", "file");
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch (error) {
    throw new HostUnavailableError(
      `cannot parse the receiver channel metadata at ${path}: ${errorMessage(error)}`,
    );
  }
  if (
    meta.v !== RECEIVER_CHANNEL_VERSION ||
    typeof meta.channel !== "string" ||
    !CHANNEL_RE.test(meta.channel) ||
    typeof meta.token !== "string" ||
    !TOKEN_RE.test(meta.token) ||
    typeof meta.generation !== "number" ||
    typeof meta.createdAt !== "number"
  ) {
    throw new HostUnavailableError(`invalid receiver channel metadata at ${path}`);
  }
  if (meta.target !== undefined) {
    const target = meta.target as Record<string, unknown> | null;
    if (
      target === null ||
      typeof target !== "object" ||
      typeof target.pid !== "number" ||
      !Number.isInteger(target.pid) ||
      target.pid <= 0 ||
      typeof target.startedAt !== "number" ||
      !Number.isFinite(target.startedAt) ||
      (target.identity !== undefined &&
        (typeof target.identity !== "string" || !/^\d{10,20}$/.test(target.identity)))
    ) {
      throw new HostUnavailableError(`invalid receiver channel target at ${path}`);
    }
  }
  return meta as unknown as ReceiverChannelMeta;
}

/* ------------------------------------------------------------ lease */

/**
 * Cross-process exclusion on the channel root (#740). `prepare` is the
 * only writer of channel.json, so two drivers — different processes or
 * checkouts — must not rotate the channel underneath each other: the
 * loser's sends would be refused, but worse, its in-flight jobs would
 * become unverifiable. The lease is an owner-only file created with
 * O_EXCL; a live owner (pid alive and lease unexpired) refuses new
 * prepares. A dead or expired lease is reclaimed. Same-process
 * re-prepare is always allowed: one process is one trust domain, and
 * tests/driver internals legitimately rotate the channel.
 */
export const RECEIVER_LEASE_TTL_MS = 30_000;

export type ReceiverLease = {
  readonly v: number;
  readonly pid: number;
  readonly nonce: string;
  readonly channel: string;
  readonly generation: number;
  readonly acquiredAt: number;
  readonly expiresAt: number;
};

const NONCE_RE = /^[0-9a-f]{32}$/;

function leaseFilePath(root: string): string {
  return join(root, "lease.json");
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readReceiverLease(root: string): ReceiverLease | null {
  const path = leaseFilePath(root);
  if (!existsSync(path)) return null;
  privatePath(path, "the receiver channel lease", "file");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch (error) {
    throw new HostUnavailableError(
      `cannot parse the receiver channel lease at ${path}: ${errorMessage(error)}`,
    );
  }
  if (
    raw.v !== RECEIVER_CHANNEL_VERSION ||
    typeof raw.pid !== "number" ||
    typeof raw.nonce !== "string" ||
    !NONCE_RE.test(raw.nonce) ||
    typeof raw.channel !== "string" ||
    typeof raw.generation !== "number" ||
    typeof raw.acquiredAt !== "number" ||
    typeof raw.expiresAt !== "number"
  ) {
    throw new HostUnavailableError(`invalid receiver channel lease at ${path}`);
  }
  return raw as unknown as ReceiverLease;
}

function leaseBody(
  meta: Pick<ReceiverChannelMeta, "channel" | "generation">,
  nonce: string,
  now: number,
): string {
  return JSON.stringify({
    v: RECEIVER_CHANNEL_VERSION,
    pid: process.pid,
    nonce,
    channel: meta.channel,
    generation: meta.generation,
    acquiredAt: now,
    expiresAt: now + RECEIVER_LEASE_TTL_MS,
  } satisfies ReceiverLease);
}

/**
 * Acquire the channel lease for `meta`. Returns the nonce the holder
 * uses for renew/release. Throws HostUnavailableError while another
 * live process holds it.
 */
function acquireReceiverLease(root: string, meta: ReceiverChannelMeta): string {
  const path = leaseFilePath(root);
  const nonce = randomBytes(16).toString("hex");
  const body = leaseBody(meta, nonce, Date.now());
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      writeFileSync(path, body, { flag: "wx", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(path, 0o600);
      return nonce;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const existing = readReceiverLease(root);
    const stale =
      existing === null ||
      existing.pid === process.pid ||
      !pidAlive(existing.pid) ||
      existing.expiresAt <= Date.now();
    if (!stale) {
      throw new HostUnavailableError(
        `the receiver channel is leased by live owner pid ${existing.pid} ` +
          `(lease expires ${new Date(existing.expiresAt).toISOString()}): ` +
          "another driver holds this channel root",
      );
    }
    rmSync(path, { force: true });
  }
  throw new HostUnavailableError("could not acquire the receiver channel lease");
}

/** Extend the lease TTL; best-effort, called by the transport's timer. */
export function renewReceiverLease(prepared: PreparedReceiverChannel): void {
  const path = leaseFilePath(prepared.root);
  try {
    const existing = readReceiverLease(prepared.root);
    if (existing === null || existing.nonce !== prepared.leaseNonce) return;
    writePrivateFile(path, leaseBody(prepared, prepared.leaseNonce, Date.now()));
  } catch {
    // Renewal is best-effort: an unreadable lease is re-evaluated by the
    // next prepare, which fails closed on a live owner.
  }
}

/** Release the lease; only the nonce holder may remove it. */
export function releaseReceiverLease(prepared: PreparedReceiverChannel): void {
  try {
    const existing = readReceiverLease(prepared.root);
    if (existing === null || existing.nonce !== prepared.leaseNonce) return;
    rmSync(leaseFilePath(prepared.root), { force: true });
  } catch {
    // A leftover lease expires on its own; release is best-effort.
  }
}

/* ------------------------------------------------------------ ledger */

/**
 * The unresolved-job ledger (#740): every published job is recorded
 * here until independent verification proves it reached a terminal
 * state, produced its result envelope, or died with its receiver
 * generation. It lives under the channel root — outside any session
 * directory — so it survives caller exit, crashes, and reboots, and a
 * later `launch()` on the same root detects what the previous owner
 * never resolved.
 */
export type ReceiverLedgerPhase = "sent" | "claimed" | "quarantined";

export type ReceiverLedgerEntry = {
  readonly v: number;
  readonly id: string;
  readonly channel: string;
  readonly instance: string;
  readonly phase: ReceiverLedgerPhase;
  readonly recordedAt: number;
  readonly resultPath?: string;
  /**
   * The After Effects process that owned this job (#750): pid plus
   * process start time. Generation-loss resolution is bound to this
   * identity — a heartbeat that merely names a different instance is
   * not proof the owning process ended. Absent on entries written
   * before #750 or by a plug-in too old to report `pid`; such entries
   * can never be resolved by generation loss (fail closed).
   */
  readonly ownerPid?: number;
  readonly ownerStartedAt?: number;
  /**
   * Windows: the census `identity` (kernel creation time, unix epoch
   * microseconds as a decimal string — #761) the owner pid was bound
   * with. `startedAt` alone is ms-precision; the full identity is what
   * `sameProcess` semantics compare, so a recycled pid is proven gone
   * only on an exact mismatch — never on "close enough".
   */
  readonly ownerIdentity?: string;
};

export type ReceiverLedger = {
  readonly v: number;
  readonly entries: readonly ReceiverLedgerEntry[];
};

const LEDGER_PHASES: readonly string[] = ["sent", "claimed", "quarantined"];

export function readReceiverLedger(root: string): ReceiverLedger {
  const path = join(root, "ledger.json");
  if (!existsSync(path)) return { v: RECEIVER_CHANNEL_VERSION, entries: [] };
  privatePath(path, "the receiver job ledger", "file");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch (error) {
    throw new HostUnavailableError(
      `cannot parse the receiver job ledger at ${path}: ${errorMessage(error)}`,
    );
  }
  if (raw.v !== RECEIVER_CHANNEL_VERSION || !Array.isArray(raw.entries)) {
    throw new HostUnavailableError(`invalid receiver job ledger at ${path}`);
  }
  const entries: ReceiverLedgerEntry[] = [];
  for (const item of raw.entries as unknown[]) {
    const e = item as Record<string, unknown>;
    if (
      e === null ||
      typeof e !== "object" ||
      e.v !== RECEIVER_CHANNEL_VERSION ||
      typeof e.id !== "string" ||
      !REQUEST_ID_RE.test(e.id) ||
      typeof e.channel !== "string" ||
      !CHANNEL_RE.test(e.channel) ||
      typeof e.instance !== "string" ||
      typeof e.phase !== "string" ||
      !LEDGER_PHASES.includes(e.phase) ||
      typeof e.recordedAt !== "number" ||
      (e.ownerPid !== undefined &&
        (typeof e.ownerPid !== "number" ||
          !Number.isInteger(e.ownerPid) ||
          e.ownerPid <= 0)) ||
      (e.ownerStartedAt !== undefined &&
        (typeof e.ownerStartedAt !== "number" ||
          !Number.isFinite(e.ownerStartedAt))) ||
      (e.ownerIdentity !== undefined &&
        (typeof e.ownerIdentity !== "string" || !/^\d{10,20}$/.test(e.ownerIdentity)))
    ) {
      throw new HostUnavailableError(`invalid receiver job ledger entry at ${path}`);
    }
    entries.push({
      v: RECEIVER_CHANNEL_VERSION,
      id: e.id,
      channel: e.channel,
      instance: e.instance,
      phase: e.phase as ReceiverLedgerPhase,
      recordedAt: e.recordedAt,
      ...(typeof e.resultPath === "string" ? { resultPath: e.resultPath } : {}),
      ...(typeof e.ownerPid === "number" ? { ownerPid: e.ownerPid } : {}),
      ...(typeof e.ownerStartedAt === "number"
        ? { ownerStartedAt: e.ownerStartedAt }
        : {}),
      ...(typeof e.ownerIdentity === "string"
        ? { ownerIdentity: e.ownerIdentity }
        : {}),
    });
  }
  return { v: RECEIVER_CHANNEL_VERSION, entries };
}

function writeReceiverLedger(root: string, entries: readonly ReceiverLedgerEntry[]): void {
  writePrivateFile(join(root, "ledger.json"), JSON.stringify({ v: RECEIVER_CHANNEL_VERSION, entries }));
}

/** Insert or replace the entry for (channel, id). */
export function upsertReceiverLedgerEntry(root: string, entry: ReceiverLedgerEntry): void {
  const ledger = readReceiverLedger(root);
  const kept = ledger.entries.filter(
    (e) => !(e.id === entry.id && e.channel === entry.channel),
  );
  writeReceiverLedger(root, [...kept, entry]);
}

/** Drop the entry for (channel, id); absent entries are a no-op. */
export function removeReceiverLedgerEntry(root: string, id: string, channel: string): void {
  const ledger = readReceiverLedger(root);
  const kept = ledger.entries.filter((e) => !(e.id === id && e.channel === channel));
  if (kept.length !== ledger.entries.length) {
    writeReceiverLedger(root, kept);
  }
}

/**
 * Prepare (or re-prepare) the channel: fresh channel id + token every
 * call, so a new session invalidates every job and heartbeat stamped
 * with the previous session's credentials. The channel lease excludes
 * other live processes for the session's lifetime (#740).
 */
export function prepareReceiverChannel(root?: string): PreparedReceiverChannel {
  const dir = root ?? defaultReceiverChannelDir();
  const inbox = join(dir, "inbox");
  const outbox = join(dir, "outbox");
  ensurePrivateDir(dir, "the receiver channel root");
  ensurePrivateDir(inbox, "the receiver inbox");
  ensurePrivateDir(outbox, "the receiver outbox");

  const meta: ReceiverChannelMeta = {
    v: RECEIVER_CHANNEL_VERSION,
    channel: `rc${randomBytes(8).toString("hex")}`,
    token: randomBytes(32).toString("hex"),
    generation: Date.now(),
    createdAt: Date.now(),
  };
  const leaseNonce = acquireReceiverLease(dir, meta);
  try {
    writePrivateFile(join(dir, "channel.json"), JSON.stringify(meta));
  } catch (error) {
    releaseReceiverLease({
      root: dir, inbox, outbox,
      channel: meta.channel, token: meta.token,
      generation: meta.generation, leaseNonce,
    });
    throw error;
  }
  return {
    root: dir, inbox, outbox,
    channel: meta.channel, token: meta.token,
    generation: meta.generation, leaseNonce,
  };
}

/**
 * Rotate the channel credentials in place (#740): the generation-CAS
 * successor of revoke+prepare for a session that already holds the
 * lease. Succeeds only while channel.json still names THIS prepared
 * generation — a channel another session rotated underneath us is
 * never clobbered.
 */
export function rotateReceiverChannel(
  prepared: PreparedReceiverChannel,
): PreparedReceiverChannel {
  const current = readChannelMeta(join(prepared.root, "channel.json"));
  if (
    current === null ||
    current.channel !== prepared.channel ||
    current.token !== prepared.token ||
    current.generation !== prepared.generation ||
    current.revoked === true
  ) {
    throw new HostUnavailableError(
      "the receiver channel changed underneath this session; refusing to rotate it",
    );
  }
  const meta: ReceiverChannelMeta = {
    v: RECEIVER_CHANNEL_VERSION,
    channel: `rc${randomBytes(8).toString("hex")}`,
    token: randomBytes(32).toString("hex"),
    generation: Date.now(),
    createdAt: Date.now(),
    // The process binding survives rotation: the same After Effects
    // keeps answering, only the credentials change (#746).
    ...(current.target === undefined ? {} : { target: current.target }),
  };
  writePrivateFile(join(prepared.root, "channel.json"), JSON.stringify(meta));
  return {
    root: prepared.root,
    inbox: prepared.inbox,
    outbox: prepared.outbox,
    channel: meta.channel,
    token: meta.token,
    generation: meta.generation,
    leaseNonce: prepared.leaseNonce,
  };
}

/**
 * Bind the channel to ONE After Effects process (#746). Until this
 * runs, channel.json carries no target and the plug-in contract is
 * "inert": no heartbeat, no claim, no side effects — in ANY After
 * Effects, owned or not. The write is generation-CAS like revoke:
 * it lands only while channel.json still names THIS prepared
 * generation and is not revoked, so a stale session can never
 * rebind a channel a newer owner took over.
 */
export function bindReceiverChannelTarget(
  prepared: PreparedReceiverChannel,
  target: ReceiverChannelTarget,
): void {
  if (!Number.isInteger(target.pid) || target.pid <= 0) {
    throw new HostUnavailableError(`invalid receiver channel target pid: ${target.pid}`);
  }
  if (!Number.isFinite(target.startedAt)) {
    throw new HostUnavailableError("invalid receiver channel target start time");
  }
  if (
    target.identity !== undefined &&
    (typeof target.identity !== "string" || !/^\d{10,20}$/.test(target.identity))
  ) {
    throw new HostUnavailableError(`invalid receiver channel target identity: ${target.identity}`);
  }
  const current = readChannelMeta(join(prepared.root, "channel.json"));
  if (
    current === null ||
    current.channel !== prepared.channel ||
    current.token !== prepared.token ||
    current.generation !== prepared.generation ||
    current.revoked === true
  ) {
    throw new HostUnavailableError(
      "the receiver channel changed underneath this session; refusing to bind a target",
    );
  }
  const meta: ReceiverChannelMeta = {
    v: RECEIVER_CHANNEL_VERSION,
    channel: prepared.channel,
    token: prepared.token,
    generation: prepared.generation,
    createdAt: current.createdAt,
    target: {
      pid: target.pid,
      startedAt: target.startedAt,
      ...(target.identity === undefined ? {} : { identity: target.identity }),
    },
  };
  writePrivateFile(join(prepared.root, "channel.json"), JSON.stringify(meta));
}

/** Re-read channel.json; null when absent. Throws on malformed. */
export function readReceiverChannelMeta(root: string): ReceiverChannelMeta | null {
  return readChannelMeta(join(root, "channel.json"));
}

/**
 * Mark the channel revoked: the plug-in stops claiming on its next
 * poll. Generation-CAS (#740): the revoked mark is written only while
 * channel.json still names THIS prepared generation, so a stale
 * session's close can never revoke a channel a newer session owns.
 * Returns whether the revocation was written.
 */
export function revokeReceiverChannel(
  prepared: PreparedReceiverChannel,
): boolean {
  const current = readChannelMeta(join(prepared.root, "channel.json"));
  if (
    current === null ||
    current.channel !== prepared.channel ||
    current.token !== prepared.token ||
    current.generation !== prepared.generation ||
    current.revoked === true
  ) {
    return false;
  }
  const meta: ReceiverChannelMeta = {
    v: RECEIVER_CHANNEL_VERSION,
    channel: prepared.channel,
    token: prepared.token,
    generation: prepared.generation,
    createdAt: Date.now(),
    revoked: true,
  };
  writePrivateFile(join(prepared.root, "channel.json"), JSON.stringify(meta));
  return true;
}

/**
 * The plug-in heartbeat, or null when absent/unreadable/malformed.
 * `state.json` going stale is the revocation signal — the plug-in
 * deliberately leaves the last heartbeat in place.
 */
export function readReceiverHeartbeat(root: string): ReceiverHeartbeat | null {
  const path = join(root, "state.json");
  if (!existsSync(path)) {
    return null;
  }
  try {
    privatePath(path, "the receiver heartbeat", "file");
  } catch {
    return null;
  }
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (
    raw.v !== RECEIVER_CHANNEL_VERSION ||
    raw.kind !== "in-ae-receiver" ||
    raw.protocol !== 1 ||
    typeof raw.instance !== "string" ||
    raw.instance.length === 0 ||
    typeof raw.channel !== "string" ||
    typeof raw.lastTick !== "number" ||
    (raw.buildSha256 !== undefined &&
      (typeof raw.buildSha256 !== "string" || !SHA256_RE.test(raw.buildSha256))) ||
    (raw.pluginVersion !== undefined && typeof raw.pluginVersion !== "string") ||
    (raw.arch !== undefined && typeof raw.arch !== "string") ||
    (raw.pid !== undefined &&
      (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0))
  ) {
    return null;
  }
  return raw as unknown as ReceiverHeartbeat;
}

/** Whether the heartbeat names THIS channel (id + token). */
export function heartbeatMatches(
  beat: ReceiverHeartbeat | null,
  prepared: Pick<PreparedReceiverChannel, "channel" | "token">,
): beat is ReceiverHeartbeat {
  return (
    beat !== null &&
    beat.channel === prepared.channel &&
    // The plug-in does not echo the token into the heartbeat; the
    // channel id rotating per prepare is what binds a heartbeat to a
    // session. The token still gates every job.
    CHANNEL_RE.test(beat.channel)
  );
}

export function receiverJobPath(prepared: PreparedReceiverChannel, id: string): string {
  if (!REQUEST_ID_RE.test(id)) {
    throw new HostUnavailableError(`invalid receiver request id: ${JSON.stringify(id)}`);
  }
  return join(prepared.inbox, `${id}${RECEIVER_JOB_SUFFIX}`);
}

export function receiverJobStatePath(prepared: PreparedReceiverChannel, id: string): string {
  if (!REQUEST_ID_RE.test(id)) {
    throw new HostUnavailableError(`invalid receiver request id: ${JSON.stringify(id)}`);
  }
  return join(prepared.outbox, `${id}${RECEIVER_STATE_SUFFIX}`);
}

/** Publish one job atomically; refuses to overwrite. */
export function publishReceiverJob(
  prepared: PreparedReceiverChannel,
  id: string,
  job: Record<string, unknown>,
): void {
  const target = receiverJobPath(prepared, id);
  if (existsSync(target)) {
    throw new HostUnavailableError(`a receiver job for ${id} already exists`);
  }
  const body = JSON.stringify(job);
  writePrivateFile(target, body);
}

/** The plug-in's per-request verdict, or null while pending. */
export function readReceiverJobStatus(
  prepared: PreparedReceiverChannel,
  id: string,
): ReceiverJobStatus | null {
  const path = receiverJobStatePath(prepared, id);
  if (!existsSync(path)) {
    return null;
  }
  try {
    privatePath(path, "the receiver job state", "file");
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    if (
      raw.v !== RECEIVER_CHANNEL_VERSION ||
      raw.id !== id ||
      typeof raw.state !== "string" ||
      (raw.channel !== undefined && typeof raw.channel !== "string")
    ) {
      return null;
    }
    return raw as unknown as ReceiverJobStatus;
  } catch {
    return null;
  }
}
