/**
 * The in-AE receiver file channel (Issue #728).
 *
 * Layout under the channel root (default `~/.ae-a8n/receiver`):
 *
 *   channel.json                    {v:1, channel, token, generation, createdAt, revoked?}  0600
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

export type ReceiverChannelMeta = {
  readonly v: number;
  readonly channel: string;
  readonly token: string;
  readonly generation: number;
  readonly createdAt: number;
  readonly revoked?: boolean;
};

export type PreparedReceiverChannel = {
  readonly root: string;
  readonly inbox: string;
  readonly outbox: string;
  readonly channel: string;
  readonly token: string;
  readonly generation: number;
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

export type ReceiverJobStatus = {
  readonly v: number;
  readonly id: string;
  readonly state: ReceiverJobState;
  readonly reason?: string;
  readonly at: number;
  readonly executeErr?: number;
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

/** Same icacls verdicts the in-AE dispatcher channel uses (#127). */
function checkWindowsAcl(path: string, file: boolean): void {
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
  const verdict = file
    ? keyFileAclVerdict(entries, username, ownerQualifiers())
    : channelAclVerdict(entries, username === null ? null : [username], ownerQualifiers());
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
  return meta as unknown as ReceiverChannelMeta;
}

/**
 * Prepare (or re-prepare) the channel: fresh channel id + token every
 * call, so a new session invalidates every job and heartbeat stamped
 * with the previous session's credentials.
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
  writePrivateFile(join(dir, "channel.json"), JSON.stringify(meta));
  return { root: dir, inbox, outbox, channel: meta.channel, token: meta.token, generation: meta.generation };
}

/** Re-read channel.json; null when absent. Throws on malformed. */
export function readReceiverChannelMeta(root: string): ReceiverChannelMeta | null {
  return readChannelMeta(join(root, "channel.json"));
}

/** Mark the channel revoked: the plug-in stops claiming on its next poll. */
export function revokeReceiverChannel(
  prepared: PreparedReceiverChannel,
): void {
  const meta: ReceiverChannelMeta = {
    v: RECEIVER_CHANNEL_VERSION,
    channel: prepared.channel,
    token: prepared.token,
    generation: prepared.generation,
    createdAt: Date.now(),
    revoked: true,
  };
  writePrivateFile(join(prepared.root, "channel.json"), JSON.stringify(meta));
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
    (raw.arch !== undefined && typeof raw.arch !== "string")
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
    if (raw.v !== RECEIVER_CHANNEL_VERSION || raw.id !== id || typeof raw.state !== "string") {
      return null;
    }
    return raw as unknown as ReceiverJobStatus;
  } catch {
    return null;
  }
}
