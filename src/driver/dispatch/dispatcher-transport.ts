/**
 * The opt-in in-AE dispatcher transport (#127, ADR-0003 candidate).
 *
 * Instead of delivering every request with an Apple Event / `DoScriptFile`
 * / `AfterFX.exe -r`, this transport writes the request envelope into a
 * private per-user channel directory. An ExtendScript dispatcher that a
 * human activated inside After Effects (`host/a8n.js` dispatcher mode)
 * polls that channel with `app.scheduleTask` and answers the same named
 * operations. No per-call OS automation, no GUI foregrounding.
 *
 * What this transport is NOT:
 *
 * - It never launches or quits After Effects. The host must already be
 *   running with the dispatcher activated; `launch()` only prepares the
 *   channel and refuses while no dispatcher heartbeat is fresh.
 * - It cannot prove which After Effects process the dispatcher lives in
 *   by itself. Ownership is always "attached"; `ae.call`,
 *   `hostEnv` and owned-only teardown refuse, exactly as for
 *   any unattested host. The one exception is *observation* evidence:
 *   when an owned `activateDispatcher()` delivery recorded which process
 *   it proved the activation ran in (`provenance.json`, #294), and that
 *   record still matches the live heartbeat and the OS process census,
 *   `attestation()`/`hostPid()` may name that pid — for monitoring and
 *   diagnostics only, never for ownership or GUI mutation.
 * - The channel is private to the OS user (0700 / verified ACLs), which
 *   stops other users — it is NOT same-user authentication. The token
 *   filters accidental writers, not a malicious process running as the
 *   same user (ADR-0003 trust boundary).
 * - A timeout is UNKNOWN and is never resent: the request file stays
 *   claimed-or-unclaimed exactly once, and the driver never retries.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { errorMessage } from "../../errors.js";
import { assertBuiltinHostAdmission } from "../../admission/gate.js";
import { readFile, writeFile } from "node:fs/promises";
import {
  writeOrStorageError,
  writeOrStorageErrorAsync,
} from "../../platform/storage-diagnostic.js";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ACTIVATION_NONCE_RE,
  dispatcherActivationScript,
  isDispatcherActivationScript,
} from "./dispatcher-activation.js";
import { HostUnavailableError } from "../core.js";
import {
  readDispatcherProvenance,
  type DispatcherProvenance,
} from "./dispatcher-provenance.js";
import {
  listAppInstances,
  type MacAppInstance,
} from "../runtime/mac-session.js";
import {
  psProcesses,
  sameProcess,
  windowsProcesses,
  type HostProcess,
} from "../hosts/host-processes.js";
import { readExtensionManifest, type ExtensionManifest } from "../../extension-manifest.js";
import {
  channelAclVerdict,
  icaclsCommand,
  keyFileAclVerdict,
  ownerQualifiers,
  parseIcacls,
} from "../../platform/windows/acl.js";
import type {
  HostAttestation,
  HostOwnership,
  HostState,
  HostTransport,
  InvokeOptions,
} from "../transport.js";
import { assertDispatchBudget, DISPATCHER_TRANSPORT_KIND, ScriptNotSentError } from "../transport.js";

export { DISPATCHER_TRANSPORT_KIND };

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const HOST_DIR = join(PACKAGE_ROOT, "host");

/** Per-user channel root when the caller does not name one. */
export function defaultDispatcherChannelDir(home: string = homedir()): string {
  return join(home, ".ae-a8n", "dispatcher");
}

export type DispatcherTransportOptions = {
  /** Channel directory. Must be absolute; created private (0700) if absent. */
  readonly channelDir?: string;
  /**
   * Test seam: the platform the *target* AE runs on — Startup placement,
   * version probing, attestation. It does not change filesystem privacy
   * checks, which always follow the real host (`process.platform`): mode
   * bits mean nothing on Windows and `icacls` does not exist on POSIX.
   */
  readonly platform?: NodeJS.Platform;
  /** Test seam: home directory for the default channel and ACL owner checks. */
  readonly homeDir?: string;
  /** Test seam: environment for the Windows ACL owner qualifiers. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: the clock, for heartbeat freshness. */
  readonly now?: () => number;
  /**
   * How stale `state.json`'s `lastTick` may be before the dispatcher
   * counts as not answering. The host rewrites it every ~2 s at the
   * default poll interval; 10 s tolerates a busy AE without calling a
   * dead dispatcher alive.
   */
  readonly heartbeatStaleMs?: number;
  /** How often the result pump checks the channel outbox. */
  readonly pumpIntervalMs?: number;
  /**
   * How long a delivered-late result is still bridged into the session
   * outbox after the caller's deadline. Covers the driver's post-timeout
   * recovery grace; after it the pending entry is dropped.
   */
  readonly lateResultMs?: number;
  /**
   * Pin the session to one dispatcher instance (#145). When set, `launch()`
   * refuses unless the answering dispatcher's heartbeat `instance` equals
   * it — a reconnect can prove it reached the same After Effects engine it
   * meant to, and a different one is refused rather than operated.
   */
  readonly expectedInstance?: string;
  /**
   * The effective host script the dispatcher must run (#146): a file built
   * by `ae-a8n extension build`, or absent for the shipped host. `prepare()`
   * stages it into the channel and records its sha256 and declared
   * extension manifest in `channel.json`; `launch()` refuses while the
   * answering dispatcher's heartbeat reports a different registered set.
   */
  readonly hostScriptPath?: string;
  /**
   * Pin the session to one AE version (#155 follow-up): `launch()` refuses
   * when the answering dispatcher's heartbeat `aeVersion` disagrees with
   * the pin on any component both sides report — compared at the precision
   * the *heartbeat* carries, so a patch-level difference is refused
   * whenever `app.version` reports one, while a less precise heartbeat is
   * verified only to its own precision (never claimed beyond it). This is
   * a *version* pin, not an executable-identity proof: the heartbeat
   * carries no pid or install path, so two installs reporting the same
   * version are indistinguishable, and a same-version different binary
   * would pass.
   */
  readonly expectedAeVersion?: string;
  /**
   * Test seam: the OS process census `attestation()` re-proves a recorded
   * activation pid against (#294). Defaults to `windowsProcesses()` on
   * win32 and `psProcesses()` elsewhere — the real host, never the
   * `platform` target seam, because the census describes this machine.
   */
  readonly processes?: () => HostProcess[];
  /**
   * Test seam: the window-server app census `attestation()` uses to
   * re-prove a recorded session (#294). Defaults to `listAppInstances()`
   * (macOS `lsappinfo`); consulted only when the provenance record
   * carries a session — Windows records carry none.
   */
  readonly appInstances?: () => MacAppInstance[];
};

/** What `state.json` says about the activated dispatcher. */
export type DispatcherHeartbeat = {
  readonly v: number;
  readonly token: string;
  readonly instance: string;
  readonly aeVersion: string;
  readonly activatedAt: number;
  readonly lastTick: number;
  readonly pollMs: number;
  /**
   * The per-delivery nonce the answering dispatcher recorded (#276). Set
   * only when the dispatcher was started by — or re-proved by — a
   * `prepareActivationScript()` delivery file; null for a human-activated
   * dispatcher and for heartbeats written before the field existed.
   */
  readonly activationNonce?: string | null;
  /**
   * Extension method names the dispatcher actually registered at activation
   * (#146), sorted. Absent in heartbeats written before the field existed;
   * {@link DispatcherTransport} normalises a missing value to `[]`, which a
   * staged extension set then mismatches — an old dispatcher cannot prove
   * it runs the staged extensions, so it is refused rather than trusted.
   */
  readonly extensionMethods?: readonly string[];
  /**
   * The registration fingerprint the activated host script declared, or
   * null when it was not built by `ae-a8n extension build`. Identity
   * evidence for staged-vs-active comparison — never proof that After
   * Effects approved the code.
   */
  readonly extensionsRegistration?: string | null;
};

/** The staged host script's identity, recorded in `channel.json`. */
export type StagedHostManifest = ExtensionManifest & {
  readonly sha256: string;
};

const CHANNEL_META = "channel.json";
const STATE_FILE = "state.json";
const ACTIVATE_SCRIPT = "activate.jsx";

/** What `DispatcherTransport.status()` reports (#147). */
export type DispatcherChannelStatus = {
  readonly channelDir: string;
  readonly activateScriptPath: string;
  /** Whether channel.json exists with a usable token — i.e. prepare() ran. */
  readonly prepared: boolean;
  readonly heartbeat: {
    readonly instance: string;
    readonly aeVersion: string;
    readonly activatedAt: number;
    readonly lastTick: number;
    /** Milliseconds since the heartbeat's last tick, on the transport's clock. */
    readonly ageMs: number;
    /** Whether the heartbeat is fresh enough to count as answering. */
    readonly fresh: boolean;
    /**
     * The per-delivery nonce the answering dispatcher recorded, or null.
     * `ae.activateDispatcher()` requires it to equal the nonce of *its*
     * delivery before reporting success — a fresh heartbeat alone only
     * proves that SOME dispatcher answers the channel.
     */
    readonly activationNonce: string | null;
    /** Extension methods the dispatcher registered at activation (#146). */
    readonly extensionMethods: readonly string[];
    /** The registration fingerprint it reported, or null. */
    readonly extensionsRegistration: string | null;
  } | null;
};
const STARTUP_SCRIPT_NAME = "a8n-dispatcher.jsx";
const REQUEST_SUFFIX = ".request.json";
const RESULT_SUFFIX = ".result.json";
const TOKEN_RE = /^[a-f0-9]{64}$/;
const REQUEST_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Outbox deliveries older than this are swept on prepare. */
const RESULT_MAX_AGE_MS = 60 * 60 * 1000;
/** Inbox leftovers older than this are swept on prepare. */
const INBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** First two version components, as AE's per-user Scripts folders are named. */
export function aeScriptsVersion(aeVersion: string): string {
  const parts = aeVersion.trim().split(".");
  if (parts.length < 2 || !/^\d+$/.test(parts[0] ?? "") || !/^\d+$/.test(parts[1] ?? "")) {
    throw new Error(`cannot derive the Scripts folder version from ${JSON.stringify(aeVersion)}`);
  }
  return `${parts[0]}.${parts[1]}`;
}

/**
 * The per-user `Scripts/Startup` directory AE reads for `aeVersion`
 * (e.g. "26.5"), as the G0 probe established (`scripts/probe/startup.mjs`).
 * This is a path computation only — whether AE 2026/2027 actually executes
 * a Startup entry is the still-open G0 question, marked unproven.
 */
export function dispatcherStartupDir(options: {
  readonly aeVersion: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const version = aeScriptsVersion(options.aeVersion);
  if (platform === "darwin") {
    // The result names a path on the *target* platform: join with that
    // platform's separators, not the host's — a Windows host computing a
    // macOS path must still produce `~/Library/Preferences/...`.
    return posix.join(
      home,
      "Library",
      "Preferences",
      "Adobe",
      "After Effects",
      version,
      "Scripts",
      "Startup",
    );
  }
  if (platform === "win32") {
    const appData = env["APPDATA"] ?? win32.join(home, "AppData", "Roaming");
    return win32.join(appData, "Adobe", "After Effects", version, "Scripts", "Startup");
  }
  throw new Error(`no per-user Scripts/Startup location is known for platform ${platform}`);
}

/** The `CFBundleShortVersionString` of an AE .app bundle, e.g. "26.5.3". */
export function aeVersionFromMacBundle(appPath: string): string {
  const plist = join(appPath, "Contents", "Info.plist");
  const text = readFileSync(plist, "utf-8");
  const short = /CFBundleShortVersionString<\/key>\s*<string>([^<]+)</.exec(text)?.[1];
  if (short === undefined) {
    throw new Error(`cannot read CFBundleShortVersionString from ${plist}`);
  }
  return short;
}

/** Resolves the .app bundle path from an install dir or a direct .app path. */
export function macBundlePath(installDir: string): string {
  return installDir.endsWith(".app") ? installDir : join(installDir, `${basename(installDir)}.app`);
}

/**
 * The AE version an install dir identifies, at the precision the install
 * records (the bundle's `CFBundleShortVersionString`, e.g. "26.5.3"), for
 * target pinning and Startup placement. Only macOS bundles carry a readable
 * version; other platforms must name the version explicitly — there is no
 * unproven version probe.
 */
export function aeVersionFromInstallDir(platform: NodeJS.Platform, installDir: string): string {
  if (platform === "darwin") {
    return aeVersionFromMacBundle(macBundlePath(installDir));
  }
  throw new Error(
    "reading the AE version from an install dir is implemented for macOS only; " +
      "pass aeVersion explicitly (unproven on this platform)",
  );
}

/**
 * The numeric components of an AE version ("26.5.3" → [26, 5, 3]). Throws
 * on anything that is not at least `major.minor` of digits — the same
 * floor `aeScriptsVersion` requires, because a pin that cannot name a
 * minor version cannot refuse a different yearly AE.
 */
export function aeVersionParts(version: string): number[] {
  // Real `app.version` strings can carry a build suffix after the last
  // numeric component (observed on AE 26.5: "26.5.3x9"). Each component
  // contributes its leading digit run; a component with no leading digits
  // is still malformed and fails closed.
  const parts = version
    .trim()
    .split(".")
    .map((part) => {
      const match = /^(\d+)/.exec(part);
      return match === null ? Number.NaN : Number(match[1]);
    });
  if (parts.length < 2 || parts.some((part) => !Number.isFinite(part))) {
    throw new Error(`cannot parse AE version ${JSON.stringify(version)}`);
  }
  return parts;
}

type PendingDelivery = {
  readonly id: string;
  /** Where the session expects the result envelope. */
  readonly resultPath: string;
  /** Drop the pending entry after this; a later result is not bridged. */
  readonly dropAt: number;
};

const fakeDispatcherChannels = new WeakMap<DispatcherTransport, () => void>();

export function isFakeDispatcher(transport: DispatcherTransport): boolean {
  return fakeDispatcherChannels.has(transport);
}

/** Creates a new channel for the in-process fake host; never adopts an existing channel. */
export function createFakeDispatcherChannel(): {
  readonly channelDir: string;
  connect(this: void, options: {
    readonly hostScriptPath: string;
    readonly heartbeatStaleMs: number;
    readonly expectedInstance?: string;
  }): DispatcherTransport;
  dispose(this: void): Promise<void>;
} {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "a8n-fake-dispatcher-"));
  const channelDir = join(root, "channel");
  const inbox = join(channelDir, "inbox");
  const outbox = join(channelDir, "outbox");
  for (const path of [channelDir, inbox, outbox]) mkdirSync(path, { mode: 0o700 });
  const directories = [root, channelDir, inbox, outbox].map((path) => ({
    path,
    identity: lstatSync(path, { bigint: true }),
  }));
  const disconnects: Array<() => Promise<void>> = [];
  let disposed = false;
  const assertChannel = () => {
    for (const { path, identity } of directories) {
      const actual = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (actual === undefined || !actual.isDirectory() || actual.isSymbolicLink() ||
          actual.dev !== identity.dev || actual.ino !== identity.ino) {
        throw new HostUnavailableError(`the private fake dispatcher directory was replaced: ${path}`);
      }
    }
  };

  return {
    channelDir,
    connect({ hostScriptPath, heartbeatStaleMs, expectedInstance }) {
      if (disposed) throw new HostUnavailableError("the private fake dispatcher channel was disposed");
      assertChannel();
      const transport = new DispatcherTransport({
        channelDir,
        hostScriptPath,
        heartbeatStaleMs,
        ...(expectedInstance === undefined ? {} : { expectedInstance }),
        processes: () => [],
        appInstances: () => [],
      });
      fakeDispatcherChannels.set(transport, assertChannel);
      disconnects.push(transport.disconnect.bind(transport));
      return transport;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await Promise.all(disconnects.map(disconnect => disconnect()));
      assertChannel();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export class DispatcherTransport implements HostTransport {
  readonly kind = DISPATCHER_TRANSPORT_KIND;
  /**
   * The dispatcher enforces the session marker through the same `dispatch`
   * table (`session.adopt` / `session.require`), so the driver may use it.
   */
  readonly verifiesDestination = true;

  readonly #platform: NodeJS.Platform;
  readonly #homeDir: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #heartbeatStaleMs: number;
  readonly #pumpIntervalMs: number;
  readonly #lateResultMs: number;
  readonly #channelDir: string;
  readonly #expectedInstance: string | undefined;
  readonly #hostScriptPath: string | undefined;
  readonly #expectedAeVersionParts: readonly number[] | undefined;
  readonly #processes: (() => HostProcess[]) | undefined;
  readonly #appInstances: (() => MacAppInstance[]) | undefined;

  #prepared = false;
  #token: string | null = null;
  #closed = false;
  #inFlight: string | null = null;
  #pump: ReturnType<typeof setInterval> | null = null;
  /**
   * The dispatcher `instance` this session bound to at launch (#145).
   * Requests carry it as `target`; a heartbeat that starts naming a
   * different instance means the answering After Effects changed, and
   * further calls are refused rather than delivered to the wrong engine.
   */
  #boundInstance: string | null = null;
  /**
   * The extension set the answering dispatcher reported at `launch()`
   * (#146) — what is actually registered inside After Effects, which
   * `launch()` proved equals the staged manifest. Null until then.
   */
  #boundExtensions: { readonly methods: readonly string[]; readonly registration: string | null } | null = null;
  /** The staged host script's identity, computed by `prepare()` (#146). */
  #stagedHost: StagedHostManifest | null = null;
  readonly #pending = new Map<string, PendingDelivery>();

  constructor(options: DispatcherTransportOptions = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#homeDir = options.homeDir ?? homedir();
    this.#env = options.env ?? process.env;
    this.#now = options.now ?? (() => Date.now());
    this.#heartbeatStaleMs = options.heartbeatStaleMs ?? 10_000;
    this.#pumpIntervalMs = options.pumpIntervalMs ?? 50;
    this.#lateResultMs = options.lateResultMs ?? 120_000;
    this.#channelDir = resolve(options.channelDir ?? defaultDispatcherChannelDir(this.#homeDir));
    this.#expectedInstance = options.expectedInstance;
    this.#hostScriptPath =
      options.hostScriptPath === undefined ? undefined : resolve(options.hostScriptPath);
    this.#expectedAeVersionParts =
      options.expectedAeVersion === undefined
        ? undefined
        : aeVersionParts(options.expectedAeVersion);
    this.#processes = options.processes;
    this.#appInstances = options.appInstances;
  }

  get channelDir(): string {
    return this.#channelDir;
  }

  get inboxDir(): string {
    return this.#inbox();
  }

  get outboxDir(): string {
    return this.#outbox();
  }

  get activateScriptPath(): string {
    return join(this.#channelDir, ACTIVATE_SCRIPT);
  }

  /* ------------------------------------------------------------ channel */

  #inbox(): string {
    return join(this.#channelDir, "inbox");
  }

  #outbox(): string {
    return join(this.#channelDir, "outbox");
  }

  #assertChannelAdmission(): void {
    const fakeChannel = fakeDispatcherChannels.get(this);
    if (fakeChannel === undefined) assertBuiltinHostAdmission();
    else fakeChannel();
  }

  #checkFakeChannelFile(path: string): void {
    const fakeChannel = fakeDispatcherChannels.get(this);
    if (fakeChannel === undefined) return;
    fakeChannel();
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info !== undefined && (!info.isFile() || info.nlink !== 1)) {
      throw new HostUnavailableError(`the fake dispatcher channel refuses a linked or nonregular file: ${path}`);
    }
  }

  #assertStartupAdmission(): void {
    assertBuiltinHostAdmission();
    if (isFakeDispatcher(this)) {
      throw new HostUnavailableError("a fake dispatcher cannot activate or install a native Startup script");
    }
  }

  /**
   * Every channel path must be a real file or directory — never a symlink —
   * on every platform: a link would let the privacy checks pass on one tree
   * while requests and the token live in another. After the shape check,
   * POSIX proves privacy with mode bits and Windows with the ACL verdict.
   */
  #checkPrivate(path: string, what: string, kind: "dir" | "file" = "dir"): void {
    const info = lstatSync(path);
    const shapeOk = kind === "file" ? info.isFile() : info.isDirectory();
    if (!shapeOk || info.isSymbolicLink()) {
      throw new HostUnavailableError(
        `${what} must be a real ${kind === "file" ? "file" : "directory"}, not a symlink: ${path}`,
      );
    }
    // Privacy is a property of the real filesystem, so it follows
    // `process.platform` — never the target-platform seam: a darwin-seamed
    // transport on a Windows host still gets the icacls ACL verdict, and a
    // win32-seamed one on POSIX still gets mode bits.
    if (process.platform === "win32") {
      this.#checkWindowsAcl(path, kind === "file");
      return;
    }
    if ((info.mode & 0o077) !== 0) {
      throw new HostUnavailableError(
        `${what} is accessible to group/other (${(info.mode & 0o777).toString(8)}); ` +
          `the in-AE channel must be private — chmod 700 ${path}`,
      );
    }
  }

  /**
   * Windows counterpart of the POSIX mode check: `icacls` is the OS's own
   * account of the ACL. The channel must not be writable by shared accounts
   * (a writer forges requests), and `channel.json` — which carries the
   * token — must be readable only by its owner. A machine where `icacls`
   * cannot answer is refused: unproven privacy is not privacy.
   */
  #checkWindowsAcl(path: string, file: boolean): void {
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
          "the in-AE channel is refused rather than assumed private",
      );
    }
    const entries = parseIcacls(output, path);
    if (entries === null) {
      throw new HostUnavailableError(`cannot parse the icacls output for ${path}`);
    }
    // The in-AE dispatcher is activated by hand inside an After Effects
    // running as this OS user, and the Node side writes as the same user:
    // the trusted writer set is exactly this account. Anything else that
    // can write the channel could inject requests, so an unnameable
    // account refuses rather than narrowing the set.
    let username: string | null = null;
    try {
      username = userInfo().username;
    } catch {
      username = null;
    }
    const verdict = file
      ? keyFileAclVerdict(entries, username, ownerQualifiers(this.#env))
      : channelAclVerdict(
          entries,
          username === null ? null : [username],
          ownerQualifiers(this.#env),
        );
    if (!verdict.ok) {
      throw new HostUnavailableError(`in-AE channel refused: ${verdict.detail}`);
    }
  }

  /**
   * Creates or validates the channel and refreshes the shipped assets.
   * Idempotent: `channel.json` (the token) is created once and reused, so a
   * dispatcher activated earlier keeps working across sessions.
   */
  async prepare(): Promise<void> {
    this.#assertChannelAdmission();
    if (this.#prepared) {
      return;
    }
    const channel = this.#channelDir;
    if (!existsSync(channel)) {
      mkdirSync(channel, { recursive: true, mode: 0o700 });
    }
    this.#checkPrivate(channel, "the in-AE dispatcher channel");
    if (process.platform !== "win32") {
      chmodSync(channel, 0o700);
    }
    for (const dir of [this.#inbox(), this.#outbox()]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { mode: 0o700 });
      }
      this.#checkPrivate(dir, `channel directory ${dir}`);
    }

    // The dispatcher runs the *effective* host script — the consumer's
    // extension build when one was supplied, the shipped host otherwise —
    // verbatim from inside the channel, beside the codec it loads (#146).
    // Staging is not adoption: what After Effects actually registered is
    // reported by the heartbeat and checked at launch().
    this.#stageHostScript(channel);
    const codec = join(channel, "a8n-json.js");
    this.#checkFakeChannelFile(codec);
    copyFileSync(join(HOST_DIR, "a8n-json.js"), codec);

    const metaPath = join(channel, CHANNEL_META);
    this.#checkFakeChannelFile(metaPath);
    let meta: { v?: unknown; token?: unknown; createdAt?: unknown; hostScript?: unknown };
    if (!existsSync(metaPath)) {
      const token = randomBytes(32).toString("hex");
      meta = { v: 1, token, createdAt: this.#now(), hostScript: this.#stagedHost };
      const contents = `${JSON.stringify(meta)}\n`;
      await writeOrStorageErrorAsync(
        metaPath,
        () =>
          writeFile(metaPath, contents, {
            mode: 0o600,
            flag: "wx",
          }),
        Buffer.byteLength(contents, "utf-8"),
      );
    } else {
      meta = JSON.parse(await readFile(metaPath, "utf-8")) as typeof meta;
    }
    this.#checkFakeChannelFile(metaPath);
    this.#checkPrivate(metaPath, "the channel metadata", "file");
    if (typeof meta.token !== "string" || !TOKEN_RE.test(meta.token)) {
      throw new HostUnavailableError(`invalid channel metadata at ${metaPath}`);
    }
    this.#token = meta.token;
    // The staged manifest is refreshed whenever the effective host script
    // changes; the token and creation time are never rewritten.
    if (JSON.stringify(meta.hostScript ?? null) !== JSON.stringify(this.#stagedHost)) {
      meta.hostScript = this.#stagedHost;
      const contents = `${JSON.stringify(meta)}\n`;
      await writeOrStorageErrorAsync(
        metaPath,
        () => writeFile(metaPath, contents, { mode: 0o600 }),
        Buffer.byteLength(contents, "utf-8"),
      );
    }

    await this.#writeActivateScript();
    this.#sweepChannel();
    this.#prepared = true;
  }

  /**
   * Copies the effective host script into the channel as `a8n.js` —
   * the file `activate.jsx` evals — and records what it declares (#146).
   * The shipped host is the default; a consumer's `extension build` output
   * is staged byte-for-byte, so the same bytes run against a real After
   * Effects and the in-repo fake host. The manifest is identity evidence
   * for the launch-time staged-vs-active check; the sha256 proves which
   * bytes were staged, never that After Effects approved them.
   */
  #stageHostScript(channel: string): void {
    const target = join(channel, "a8n.js");
    this.#checkFakeChannelFile(target);
    // Read the effective bytes once: the staged file, the recorded sha256
    // and the parsed manifest all describe the same buffer.
    let source: Buffer;
    if (this.#hostScriptPath === undefined) {
      source = readFileSync(join(HOST_DIR, "a8n.js"));
    } else {
      try {
        source = readFileSync(this.#hostScriptPath);
      } catch (error) {
        throw new HostUnavailableError(
          `host script not found: ${this.#hostScriptPath} (${errorMessage(error)})`,
        );
      }
    }
    writeOrStorageError(target, () => writeFileSync(target, source), source.length);
    const sha256 = createHash("sha256").update(source).digest("hex");
    if (this.#hostScriptPath === undefined) {
      this.#stagedHost = { sha256, methods: [], registration: null };
      return;
    }
    const manifest = readExtensionManifest(source.toString("utf-8"));
    this.#stagedHost = {
      sha256,
      methods: manifest === null ? [] : [...manifest.methods],
      registration: manifest === null ? null : manifest.registration,
    };
  }

  async #writeActivateScript(): Promise<void> {
    if (this.#token === null) {
      throw new Error("channel is not prepared");
    }
    const token = this.#token;
    const script = dispatcherActivationScript({
      channelDir: this.#channelDir,
      token,
    });
    const contents = isFakeDispatcher(this) ? `if ($.__a8nFakeRuntime === true) {\n${script}}\n` : script;
    const target = join(this.#channelDir, ACTIVATE_SCRIPT);
    this.#checkFakeChannelFile(target);
    await writeOrStorageErrorAsync(
      target,
      () => writeFile(target, contents, { mode: 0o600 }),
      Buffer.byteLength(contents, "utf-8"),
    );
  }

  /**
   * Stages the private per-call activation file `ae.activateDispatcher()`
   * delivers through `AfterFX.exe -r` (#276).
   *
   * Unlike `activate.jsx` — the stable, human-runnable script `prepare()`
   * writes — this file carries a fresh random `nonce` and lives at an
   * unpredictable name inside the same private channel directory. The
   * dispatcher records the nonce in its heartbeat, which is the only
   * evidence that *this* delivery reached an After Effects: a heartbeat
   * that was already fresh before the `-r` spawn cannot satisfy it.
   *
   * The caller owns cleanup of `path`: it must survive until After
   * Effects has read it, which is only proven once the nonce appears in
   * the heartbeat (or never, on timeout — a still-pending script-trust
   * dialog may read it later, so a timed-out file is intentionally left).
   */
  async prepareActivationScript(): Promise<{ readonly path: string; readonly nonce: string }> {
    this.#assertStartupAdmission();
    await this.prepare();
    if (this.#token === null) {
      throw new Error("channel is not prepared");
    }
    const nonce = randomBytes(16).toString("hex");
    if (!ACTIVATION_NONCE_RE.test(nonce)) {
      throw new Error("internal error: generated activation nonce is malformed");
    }
    const path = join(this.#channelDir, `activate-${nonce}.jsx`);
    const token = this.#token;
    const contents = dispatcherActivationScript({
      channelDir: this.#channelDir,
      token,
      nonce,
    });
    await writeOrStorageErrorAsync(
      path,
      () => writeFile(path, contents, { mode: 0o600 }),
      Buffer.byteLength(contents, "utf-8"),
    );
    return { path, nonce };
  }

  /**
   * Removes channel leftovers no caller can still be waiting for: expired
   * unclaimed requests, ancient claims, and unread results. Anything younger
   * stays — an UNKNOWN request is never deleted by the side that sent it.
   */
  #sweepChannel(): void {
    fakeDispatcherChannels.get(this)?.();
    const now = this.#now();
    for (const dir of [this.#inbox(), this.#outbox()]) {
      if (!existsSync(dir)) {
        continue;
      }
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        try {
          this.#checkFakeChannelFile(path);
          const age = now - statSync(path).mtimeMs;
          if (name.endsWith(REQUEST_SUFFIX)) {
            // A request is safe to drop only when its own deadline has passed.
            try {
              const request = JSON.parse(readFileSync(path, "utf-8")) as {
                timeoutMs?: unknown;
              };
              const timeoutMs = typeof request.timeoutMs === "number" ? request.timeoutMs : 0;
              if (age > timeoutMs + 5_000 || age > INBOX_MAX_AGE_MS) {
                rmSync(path, { force: true });
              }
            } catch {
              if (age > INBOX_MAX_AGE_MS) {
                rmSync(path, { force: true });
              }
            }
          } else if (name.endsWith(".claimed") || name.endsWith(RESULT_SUFFIX)) {
            const horizon = name.endsWith(RESULT_SUFFIX) ? RESULT_MAX_AGE_MS : INBOX_MAX_AGE_MS;
            if (age > horizon) {
              rmSync(path, { force: true });
            }
          }
        } catch {
          // A file that cannot be stat'ed is left alone.
        }
      }
    }
  }

  /* ------------------------------------------------------------ heartbeat */

  #readHeartbeat(): DispatcherHeartbeat | null {
    try {
      const path = join(this.#channelDir, STATE_FILE);
      this.#checkFakeChannelFile(path);
      const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<DispatcherHeartbeat>;
      if (
        raw.v !== 1 ||
        typeof raw.token !== "string" ||
        raw.token !== this.#token ||
        typeof raw.lastTick !== "number" ||
        typeof raw.instance !== "string" ||
        typeof raw.aeVersion !== "string" ||
        typeof raw.activatedAt !== "number" ||
        typeof raw.pollMs !== "number"
      ) {
        return null;
      }
      const beat = raw as DispatcherHeartbeat;
      // Extension fields are fail-closed: absent means a pre-#146 heartbeat
      // (normalised to "none"), but a field that is *present and malformed*
      // invalidates the whole heartbeat — filtering it could make a wrong
      // set compare equal to the staged one.
      const rawRecord = raw as unknown as Record<string, unknown>;
      if (
        ("extensionMethods" in rawRecord &&
          (!Array.isArray(rawRecord["extensionMethods"]) ||
            !rawRecord["extensionMethods"].every((name) => typeof name === "string"))) ||
        ("extensionsRegistration" in rawRecord &&
          rawRecord["extensionsRegistration"] !== null &&
          typeof rawRecord["extensionsRegistration"] !== "string") ||
        ("activationNonce" in rawRecord &&
          rawRecord["activationNonce"] !== null &&
          typeof rawRecord["activationNonce"] !== "string")
      ) {
        return null;
      }
      return {
        ...beat,
        activationNonce:
          typeof beat.activationNonce === "string" ? beat.activationNonce : null,
        extensionMethods: Array.isArray(beat.extensionMethods)
          ? [...beat.extensionMethods]
          : [],
        extensionsRegistration:
          typeof beat.extensionsRegistration === "string" ? beat.extensionsRegistration : null,
      };
    } catch {
      return null;
    }
  }

  /** The token `channel.json` already holds, or null when absent/unreadable. */
  #storedToken(): string | null {
    try {
      const path = join(this.#channelDir, CHANNEL_META);
      this.#checkFakeChannelFile(path);
      const meta = JSON.parse(readFileSync(path, "utf-8")) as {
        token?: unknown;
      };
      return typeof meta.token === "string" && TOKEN_RE.test(meta.token) ? meta.token : null;
    } catch {
      return null;
    }
  }

  #heartbeatFresh(): boolean {
    const beat = this.#readHeartbeat();
    return beat !== null && this.#now() - beat.lastTick <= this.#heartbeatStaleMs;
  }

  /**
   * What `ae-a8n dispatcher status` reports (#147): the channel paths, the
   * freshest heartbeat the channel has, and whether it is still fresh.
   * `heartbeat` is null when no dispatcher has ever answered — that is
   * "unproven", never a pass. `extensionMethods`/`extensionsRegistration`
   * are read defensively: heartbeats written before #146 carry neither
   * field and report as empty/null rather than failing the read.
   */
  status(): DispatcherChannelStatus {
    // Read-only: a diagnostic must not create or rewrite the channel. The
    // token is loaded from channel.json when prepare() has not run; without
    // it no heartbeat can be validated, which reports as "no answer".
    this.#token ??= this.#storedToken();
    const prepared = this.#token !== null;
    const beat = this.#readHeartbeat();
    if (beat === null) {
      return {
        channelDir: this.#channelDir,
        activateScriptPath: this.activateScriptPath,
        prepared,
        heartbeat: null,
      };
    }
    const raw = beat as unknown as Record<string, unknown>;
    const extensionMethods = Array.isArray(raw["extensionMethods"])
      ? (raw["extensionMethods"] as unknown[]).filter(
          (name): name is string => typeof name === "string",
        )
      : [];
    const extensionsRegistration =
      typeof raw["extensionsRegistration"] === "string"
        ? raw["extensionsRegistration"]
        : null;
    const activationNonce =
      typeof raw["activationNonce"] === "string" ? raw["activationNonce"] : null;
    const ageMs = Math.max(0, this.#now() - beat.lastTick);
    return {
      channelDir: this.#channelDir,
      activateScriptPath: this.activateScriptPath,
      prepared,
      heartbeat: {
        instance: beat.instance,
        aeVersion: beat.aeVersion,
        activatedAt: beat.activatedAt,
        lastTick: beat.lastTick,
        ageMs,
        fresh: ageMs <= this.#heartbeatStaleMs,
        activationNonce,
        extensionMethods,
        extensionsRegistration,
      },
    };
  }

  /**
   * Waits until the answering dispatcher's heartbeat is fresh AND reports
   * `nonce` as its `activationNonce` — the post-delivery proof
   * `ae.activateDispatcher()` requires (#276).
   *
   * A fresh heartbeat alone is not enough: `prepare()` keeps an existing
   * `state.json`, so a dispatcher that was already answering (on this or
   * any other After Effects sharing the channel) would satisfy a
   * freshness check without this delivery ever running. The nonce is
   * generated per call and can only appear if the delivered script
   * executed, so matching it is the evidence that THIS `-r` delivery
   * activated a dispatcher on this channel.
   *
   * Resolves with the matching heartbeat; rejects on timeout. The caller
   * still owns the ownership re-check — the nonce proves the script ran
   * on *an* AE answering this channel, not which OS process that was.
   */
  async waitForActivationNonce(
    nonce: string,
    timeoutMs: number,
  ): Promise<NonNullable<DispatcherChannelStatus["heartbeat"]>> {
    const deadline = this.#now() + timeoutMs;
    for (;;) {
      const beat = this.status().heartbeat;
      if (beat !== null && beat.fresh && beat.activationNonce === nonce) {
        return beat;
      }
      if (this.#now() >= deadline) {
        throw new Error(
          `no fresh dispatcher heartbeat carrying activation nonce ${nonce} ` +
            `appeared within ${timeoutMs} ms`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /* -------------------------------------------------------------- launch */

  async available(): Promise<boolean> {
    try {
      await this.prepare();
    } catch {
      return false;
    }
    return this.#heartbeatFresh();
  }

  /**
   * Prepares the channel, then refuses unless a dispatcher heartbeat is
   * fresh. Activation is a human action — Run Script File on
   * `activate.jsx`, or a Startup entry installed with
   * {@link installStartupScript} — so "prepared but silent" is reported as
   * exactly that instead of degenerating into a probe timeout.
   */
  async launch(): Promise<void> {
    await this.prepare();
    if (!this.#heartbeatFresh()) {
      throw new HostUnavailableError(
        "the in-AE dispatcher channel is prepared but no dispatcher is answering " +
          `(no fresh ${STATE_FILE}). Activate it once per After Effects process:\n` +
          `  1. In After Effects: File > Scripts > Run Script File, select\n` +
          `       ${this.activateScriptPath}\n` +
          "  2. Or install it into the per-user Scripts/Startup folder with\n" +
          "       ae-a8n dispatcher startup install --ae-version <v>\n" +
          "       (DispatcherTransport.installStartupScript() does the same from code).\n" +
          "The lifecycle is also scriptable: `ae-a8n dispatcher prepare` stages the\n" +
          "channel and prints these steps; `ae-a8n dispatcher status` reports what\n" +
          "the heartbeat currently proves. " +
          "AE may ask once for 'Allow Scripts to Write Files and Access Network'; " +
          "that consent is yours to give. This transport never launches or quits AE.",
      );
    }
    const beat = this.#readHeartbeat();
    if (beat === null) {
      // #heartbeatFresh() passed, so this is unreachable in practice; kept
      // so a future freshness change cannot silently bind to nothing.
      throw new HostUnavailableError("the dispatcher heartbeat could not be read");
    }
    if (this.#expectedInstance !== undefined && beat.instance !== this.#expectedInstance) {
      throw new HostUnavailableError(
        `the answering dispatcher is instance ${beat.instance}, not the pinned ` +
          `${this.#expectedInstance}: refusing to operate a different After Effects. ` +
          "Re-run without the instance pin, or with the instance `ae-a8n dispatcher status` reports.",
      );
    }
    if (this.#expectedAeVersionParts !== undefined) {
      // Version-level target binding: the heartbeat reports `app.version`
      // but no pid or install path, so this proves the answering AE is the
      // pinned *version*, never that it is the pinned executable. Every
      // component both sides report must match, at the heartbeat's
      // precision; a malformed heartbeat version fails closed the same
      // way, and fewer than major.minor components can never satisfy a pin.
      let answering: number[] | null = null;
      try {
        answering = aeVersionParts(beat.aeVersion);
      } catch {
        answering = null;
      }
      const shared =
        answering === null
          ? 0
          : Math.min(this.#expectedAeVersionParts.length, answering.length);
      const match =
        answering !== null &&
        shared >= 2 &&
        this.#expectedAeVersionParts
          .slice(0, shared)
          .every((part, index) => part === answering[index]);
      if (!match) {
        throw new HostUnavailableError(
          `the answering dispatcher reports AE ${beat.aeVersion}, not the pinned ` +
            `${this.#expectedAeVersionParts.join(".")}: refusing to operate a different ` +
            "After Effects version. Activate the dispatcher inside the intended install, " +
            "or drop the version pin.",
        );
      }
    }
    this.#assertExtensionSet(beat);
    this.#boundInstance = beat.instance;
  }

  /**
   * Refuses to bind while the dispatcher's registered extension set differs
   * from what this session staged (#146). The heartbeat reports what After
   * Effects actually registered at activation; `channel.json` records what
   * `prepare()` staged. A mismatch means the running After Effects loaded a
   * different host script — extension changes are never adopted implicitly,
   * and a dispatcher cannot be re-activated inside a running AE (the host
   * refuses a second one), so the remedy is a fresh activation.
   */
  #assertExtensionSet(beat: DispatcherHeartbeat): void {
    const staged = this.#stagedHost;
    if (staged === null) {
      return;
    }
    const activeMethods = [...(beat.extensionMethods ?? [])].sort();
    const stagedMethods = [...staged.methods].sort();
    const methodsMatch =
      activeMethods.length === stagedMethods.length &&
      activeMethods.every((name, index) => name === stagedMethods[index]);
    const registration = beat.extensionsRegistration ?? null;
    if (!methodsMatch || registration !== staged.registration) {
      throw new HostUnavailableError(
        "the answering dispatcher registered a different extension set than this " +
          "session staged — the running After Effects loaded a different host script. " +
          `Staged: ${staged.methods.length} method(s), registration ${staged.registration ?? "none"}; ` +
          `active: ${activeMethods.length} method(s), registration ${registration ?? "none"}. ` +
          "Extension changes are never adopted while a dispatcher runs. Reactivate: " +
          `restart After Effects, then File > Scripts > Run Script File on ${this.activateScriptPath}.`,
      );
    }
    this.#boundExtensions = { methods: activeMethods, registration };
  }

  /**
   * The extension methods the answering dispatcher reported at `launch()`
   * (#146) — the set actually registered inside After Effects — or null
   * before a successful launch. `ae.extensionMethods()` exposes this set,
   * never the staged declaration alone.
   */
  boundExtensions(): {
    readonly methods: readonly string[];
    readonly registration: string | null;
  } | null {
    return this.#boundExtensions;
  }

  /**
   * The extension method names the answering dispatcher reports *right
   * now* in its heartbeat (#146), or null when no fresh heartbeat exists —
   * "cannot say" is never reported as "none registered". The optional
   * `HostTransport.activeExtensionMethods` hook.
   */
  activeExtensionMethods(): readonly string[] | null {
    const beat = this.#readHeartbeat();
    if (beat === null || this.#now() - beat.lastTick > this.#heartbeatStaleMs) {
      return null;
    }
    return beat.extensionMethods ?? [];
  }

  /**
   * The dispatcher instance this session is bound to, or null before
   * `launch()` binds one. Evidence for target identification and reconnect
   * pinning — never authority for ownership.
   */
  boundInstance(): string | null {
    return this.#boundInstance;
  }

  /**
   * Refuses to deliver when the channel's answering dispatcher is no longer
   * the instance this session bound to (#145). A missing or stale heartbeat
   * is *not* a mismatch: the request may still be claimed, so it is written
   * and the caller's deadline decides UNKNOWN exactly as before.
   */
  #assertTargetCurrent(): void {
    if (this.#boundInstance === null) {
      return;
    }
    const beat = this.#readHeartbeat();
    if (beat !== null && beat.instance !== this.#boundInstance) {
      throw new ScriptNotSentError(
        `the answering dispatcher is now instance ${beat.instance}, not the ` +
          `${this.#boundInstance} this session bound to; the request was not sent`,
      );
    }
    // The extension set is fixed at activation, so a heartbeat that still
    // names this instance but reports a different set means the channel's
    // state file was replaced underneath the session — refuse rather than
    // let the call reach a dispatcher whose real set is unproven (#146).
    const bound = this.#boundExtensions;
    if (bound !== null && beat !== null) {
      const active = [...(beat.extensionMethods ?? [])].sort();
      const expected = [...bound.methods].sort();
      const same =
        active.length === expected.length &&
        active.every((name, index) => name === expected[index]) &&
        (beat.extensionsRegistration ?? null) === bound.registration;
      if (!same) {
        throw new ScriptNotSentError(
          "the answering dispatcher's extension set no longer matches what this " +
            "session verified at launch; the request was not sent. Reactivate the " +
            "dispatcher (restart After Effects, then run activate.jsx again).",
        );
      }
    }
  }

  /**
   * Fast liveness check for the driver's readiness gate: resolves true as
   * soon as a fresh heartbeat is seen, false when `timeoutMs` runs out.
   */
  async awaitScriptable(timeoutMs: number): Promise<boolean> {
    const deadline = this.#now() + timeoutMs;
    for (;;) {
      if (this.#heartbeatFresh()) {
        return true;
      }
      if (this.#now() >= deadline) {
        return false;
      }
      await new Promise((done) => setTimeout(done, Math.min(200, Math.max(10, deadline - this.#now()))));
    }
  }

  /* -------------------------------------------------------------- invoke */

  /**
   * Session layout contract (`entryScriptPath` in bootstrap.ts): the entry
   * script is `<sessionRoot>/staging/<id>.entry.jsx`, the request is
   * `<sessionRoot>/inbox/<id>.request.json`, the expected result is
   * `<sessionRoot>/outbox/<id>.result.json`.
   */
  #pathsFromEntry(entryScriptPath: string): {
    requestPath: string;
    resultPath: string;
    id: string;
  } {
    const stagingDir = dirname(entryScriptPath);
    const sessionRoot = dirname(stagingDir);
    const id = basename(entryScriptPath, ".entry.jsx");
    if (!REQUEST_ID_RE.test(id)) {
      throw new ScriptNotSentError(`unrecognised dispatcher entry script name: ${entryScriptPath}`);
    }
    return {
      id,
      requestPath: join(sessionRoot, "inbox", `${id}.request.json`),
      resultPath: join(sessionRoot, "outbox", `${id}.result.json`),
    };
  }

  async invoke(entryScriptPath: string, options: InvokeOptions = {}): Promise<void> {
    this.#assertChannelAdmission();
    assertDispatchBudget(options);
    if (this.#closed) {
      throw new Error("dispatcher transport is closed");
    }
    if (this.#inFlight !== null) {
      // The channel is strictly one-in-flight: a second request while one is
      // unanswered is refused before it is ever written, never queued behind
      // an uncertain outcome.
      throw new ScriptNotSentError(
        `the in-AE dispatcher already has request ${this.#inFlight} in flight`,
      );
    }
    await this.prepare();
    this.#assertTargetCurrent();
    const paths = this.#pathsFromEntry(entryScriptPath);
    let request: Record<string, unknown>;
    try {
      request = JSON.parse(await readFile(paths.requestPath, "utf-8")) as Record<string, unknown>;
    } catch (error) {
      throw new ScriptNotSentError(
        `cannot read the request the driver wrote: ${errorMessage(error)}`,
      );
    }
    if (request["v"] !== 1 || request["id"] !== paths.id) {
      throw new ScriptNotSentError("the driver's request envelope does not match its entry script");
    }
    // The token is the channel's shared secret with its dispatcher; it is
    // added here, at the boundary, and never appears in the session files.
    // `target` names the dispatcher instance this session bound to (#145):
    // a dispatcher answering for a different After Effects skips the file
    // instead of running it, which is what keeps two live dispatchers on one
    // channel from misdelivering each other's work.
    const channelRequest = {
      ...request,
      token: this.#token,
      ...(this.#boundInstance === null ? {} : { target: this.#boundInstance }),
    };
    const target = join(this.#inbox(), `${paths.id}${REQUEST_SUFFIX}`);
    this.#checkFakeChannelFile(target);
    if (existsSync(target)) {
      throw new ScriptNotSentError(`a channel request for ${paths.id} already exists`);
    }
    const part = `${target}.part`;
    this.#checkFakeChannelFile(part);
    const body = JSON.stringify(channelRequest);
    await writeOrStorageErrorAsync(
      part,
      () => writeFile(part, body, { mode: 0o600, ...(isFakeDispatcher(this) ? { flag: "wx" } : {}) }),
      Buffer.byteLength(body, "utf-8"),
    );
    try {
      this.#checkFakeChannelFile(part);
      assertDispatchBudget(options);
      if (this.#closed || this.#inFlight !== null) {
        throw new ScriptNotSentError("dispatcher no longer available before publication");
      }
      this.#assertTargetCurrent();
      assertDispatchBudget(options);
    } catch (error) {
      this.#checkFakeChannelFile(part);
      rmSync(part, { force: true });
      throw error;
    }
    renameSync(part, target);

    this.#inFlight = paths.id;
    this.#pending.set(paths.id, {
      id: paths.id,
      resultPath: paths.resultPath,
      dropAt: this.#now() + this.#lateResultMs,
    });
    this.#ensurePump();
  }

  /* ------------------------------------------------------------ delivery */

  #ensurePump(): void {
    if (this.#pump !== null) {
      return;
    }
    this.#pump = setInterval(() => this.#pumpOnce(), this.#pumpIntervalMs);
    // The pump must never keep the process alive on its own.
    this.#pump.unref?.();
  }

  #pumpOnce(): void {
    if (this.#closed || this.#pending.size === 0) {
      this.#stopPump();
      return;
    }
    try {
      fakeDispatcherChannels.get(this)?.();
    } catch {
      this.#stopPump();
      return;
    }
    const now = this.#now();
    for (const [id, pending] of this.#pending) {
      if (now > pending.dropAt) {
        this.#pending.delete(id);
        if (this.#inFlight === id) {
          this.#inFlight = null;
        }
        continue;
      }
      const channelResult = join(this.#outbox(), `${id}${RESULT_SUFFIX}`);
      if (!existsSync(channelResult)) {
        continue;
      }
      // Deliver only an envelope that names this request: a mismatched or
      // malformed file is left in the outbox as evidence and the caller
      // keeps waiting (then reports UNKNOWN) rather than reading a guess.
      let envelope: { v?: unknown; id?: unknown };
      try {
        this.#checkFakeChannelFile(channelResult);
        envelope = JSON.parse(readFileSync(channelResult, "utf-8")) as { v?: unknown; id?: unknown };
      } catch {
        continue;
      }
      if (envelope.v !== 1 || envelope.id !== id) {
        continue;
      }
      try {
        this.#publishResult(pending.resultPath, readFileSync(channelResult));
      } catch {
        continue;
      }
      rmSync(channelResult, { force: true });
      this.#pending.delete(id);
      if (this.#inFlight === id) {
        this.#inFlight = null;
      }
    }
    if (this.#pending.size === 0) {
      this.#stopPump();
    }
  }

  /** Same publish-by-rename the session workspace uses: never a partial file. */
  #publishResult(target: string, contents: string | Buffer): void {
    const part = `${target}.part`;
    writeOrStorageError(
      target,
      () => {
        writeFileSync(part, contents);
        rmSync(target, { force: true });
        renameSync(part, target);
      },
      typeof contents === "string" ? Buffer.byteLength(contents, "utf-8") : contents.length,
    );
  }

  #stopPump(): void {
    if (this.#pump !== null) {
      clearInterval(this.#pump);
      this.#pump = null;
    }
  }

  /* -------------------------------------------------------- HostTransport */

  ownership(): HostOwnership {
    return {
      kind: "attached",
      evidence:
        "the dispatcher runs inside an After Effects this session did not start " +
        "and cannot identify; the channel proves only that it shares this OS user",
    };
  }

  hostState(): HostState {
    // The transport sees files, not processes: it cannot prove the AE process
    // exists, so it says "unknown" rather than guessing "alive".
    return "unknown";
  }

  /**
   * The OS process census for this machine — `windowsProcesses()` on
   * win32, `psProcesses()` elsewhere. Follows `process.platform`, never
   * the `#platform` target seam: the census describes the host the
   * channel lives on.
   */
  #hostProcesses(): HostProcess[] {
    const list = this.#processes ?? (process.platform === "win32" ? windowsProcesses : psProcesses);
    return list();
  }

  /**
   * The After Effects process this session's dispatcher provably runs
   * in, or null when nothing proves it (#294).
   *
   * Three independent facts must all hold; any one failing means
   * "unattested", never a guess:
   *
   *   1. `provenance.json` exists and parses — written only by an owned
   *      `activateDispatcher()` delivery, which knew the pid it started.
   *      Its `host.platform` must be this machine's platform: a record
   *      written elsewhere names a process that cannot exist here.
   *   2. The answering heartbeat still reports the exact activation the
   *      record is bound to (`instance` + `activatedAt` +
   *      `activationNonce`). A human re-activation or a second AE taking
   *      the channel over changes these and invalidates the record.
   *      Freshness is deliberately NOT required: a stale heartbeat while
   *      AE is wedged is exactly when supervision needs the pid.
   *   3. The OS census still shows that pid as the same process — same
   *      pid *and* start identity (`sameProcess`: Windows creation time,
   *      POSIX start time within `ps`' one-second resolution). A reused
   *      pid is a different process and attests nothing. When the record
   *      carries a GUI session, the window-server census must still place
   *      that pid in it — a session move fails closed the same way.
   *
   * What this is NOT: ownership. The record proves which process the
   * activation ran in; it does not prove this session may mutate it.
   * GUI mutation authority stays with the script transport's own
   * attestation. A census or provenance that cannot be read fails
   * closed to null.
   */
  #attestedHost(): {
    readonly pid: number;
    readonly sessionUid: number | null;
    readonly sessionAsid: number | null;
    readonly sessionUser: string | null;
  } | null {
    if (isFakeDispatcher(this)) return null;
    // Same lazy token load `status()` does: attestation must work for a
    // transport that never ran prepare() itself.
    this.#token ??= this.#storedToken();
    let provenance: DispatcherProvenance | null;
    try {
      provenance = readDispatcherProvenance(this.#channelDir);
    } catch {
      // Unreadable or foreign provenance is "unusable", not "absent" —
      // either way nothing may be attested from it.
      return null;
    }
    if (provenance === null || provenance.host.platform !== process.platform) {
      return null;
    }
    const beat = this.#readHeartbeat();
    if (
      beat === null ||
      beat.instance !== provenance.instance ||
      beat.activatedAt !== provenance.activatedAt ||
      (beat.activationNonce ?? null) !== provenance.activationNonce
    ) {
      return null;
    }
    const known: HostProcess = {
      pid: provenance.host.pid,
      startedAt: provenance.host.startedAt,
      executable: provenance.host.executable,
      ...(provenance.host.identity === null
        ? {}
        : { identity: provenance.host.identity }),
    };
    let census: HostProcess[];
    try {
      census = this.#hostProcesses();
    } catch {
      return null;
    }
    if (!census.some((p) => sameProcess(process.platform, p, known))) {
      return null;
    }
    // A recorded session must still be the process's session: the pid can
    // survive a GUI-session move (fast user switching), and attesting the
    // stale session would point supervision at a screen the process no
    // longer owns. `ps` cannot see the login session, so the window
    // server's app census answers it — same fail-closed rule as the
    // pid check: unreadable or absent means unattested.
    const session = provenance.session;
    if (session !== null) {
      if (session.asid === null) {
        return null;
      }
      let apps: MacAppInstance[];
      try {
        apps = (this.#appInstances ?? listAppInstances)();
      } catch {
        return null;
      }
      const inSession = apps.some(
        (app) =>
          app.pid === provenance.host.pid &&
          app.uid === session.uid &&
          app.asid === session.asid,
      );
      if (!inSession) {
        return null;
      }
    }
    return {
      pid: provenance.host.pid,
      sessionUid: provenance.session?.uid ?? null,
      sessionAsid: provenance.session?.asid ?? null,
      sessionUser: provenance.session?.user ?? null,
    };
  }

  /**
   * The pid of the host process, when recorded activation provenance
   * still proves it (#294). Diagnostics/monitoring evidence only —
   * never authority for ownership or for addressing a process.
   */
  hostPid(): number | null {
    return this.#attestedHost()?.pid ?? null;
  }

  /**
   * What the transport can attest: the dispatch executes inside an After
   * Effects on this machine under this OS user (the private channel is
   * the evidence), in "local" mode per ADR-0003. The pid and GUI session
   * are named only when recorded activation provenance still verifies
   * against the live heartbeat and process census (#294); otherwise they
   * stay null rather than borrowed.
   */
  attestation(): Partial<HostAttestation> {
    const host = this.#attestedHost();
    return {
      pid: host?.pid ?? null,
      ownedProcess: null,
      platform:
        this.#platform === "win32" || this.#platform === "darwin"
          ? { os: this.#platform, arch: "unknown" }
          : null,
      executionMode: "local",
      sessionUid: host?.sessionUid ?? null,
      sessionAsid: host?.sessionAsid ?? null,
      sessionUser: host?.sessionUser ?? null,
      targetInstance: this.#boundInstance,
    };
  }

  disconnect(): Promise<void> {
    this.#closed = true;
    this.#stopPump();
    this.#pending.clear();
    this.#inFlight = null;
    return Promise.resolve();
  }

  close(): Promise<void> {
    return this.disconnect();
  }

  /* --------------------------------------------------- activation (T2) */

  /**
   * The per-user `Scripts/Startup` folder for `aeVersion` (e.g. "26.5" or
   * "26.5.0") on this platform. Pure path computation; whether AE runs the
   * entry is the G0 question and stays unproven until real-host evidence.
   */
  startupDirFor(aeVersion: string): string {
    return dispatcherStartupDir({
      aeVersion,
      platform: this.#platform,
      homeDir: this.#homeDir,
      env: this.#env,
    });
  }

  /**
   * The AE version for Startup placement. On macOS an install dir (or .app
   * path) is read for `CFBundleShortVersionString`; elsewhere `aeVersion`
   * must be given explicitly — there is no unproven version probe.
   */
  resolveAeVersion(options: { readonly aeVersion?: string; readonly installDir?: string }): string {
    if (options.aeVersion !== undefined) {
      return aeScriptsVersion(options.aeVersion);
    }
    if (options.installDir === undefined) {
      throw new Error("pass aeVersion or installDir to place the dispatcher in Scripts/Startup");
    }
    // Startup folders are named at major.minor; the install's recorded
    // version may carry a patch component, so normalize here.
    return aeScriptsVersion(aeVersionFromInstallDir(this.#platform, options.installDir));
  }

  /**
   * Copies `activate.jsx` into the per-user `Scripts/Startup` folder so AE
   * activates the dispatcher on launch. Refuses to overwrite a file that is
   * not recognisably ours. Returns the installed path.
   */
  async installStartupScript(options: { readonly aeVersion?: string; readonly installDir?: string }): Promise<string> {
    this.#assertStartupAdmission();
    await this.prepare();
    const version = this.resolveAeVersion(options);
    const dir = this.startupDirFor(version);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, STARTUP_SCRIPT_NAME);
    const source = readFileSync(this.activateScriptPath, "utf-8");
    if (existsSync(target)) {
      const existing = readFileSync(target, "utf-8");
      if (!isDispatcherActivationScript(existing)) {
        throw new Error(
          `refusing to overwrite ${target}: it is not an ae-a8n dispatcher script`,
        );
      }
    }
    await writeOrStorageErrorAsync(
      target,
      () => writeFile(target, source, { mode: 0o644 }),
      Buffer.byteLength(source, "utf-8"),
    );
    return target;
  }

  /**
   * Removes the Startup entry, but only when it is recognisably ours —
   * anything else at that path is left alone and reported.
   */
  uninstallStartupScript(options: { readonly aeVersion?: string; readonly installDir?: string }): string | null {
    this.#assertStartupAdmission();
    const version = this.resolveAeVersion(options);
    const target = join(this.startupDirFor(version), STARTUP_SCRIPT_NAME);
    if (!existsSync(target)) {
      return null;
    }
    const existing = readFileSync(target, "utf-8");
    if (!isDispatcherActivationScript(existing)) {
      throw new Error(`refusing to remove ${target}: it is not an ae-a8n dispatcher script`);
    }
    rmSync(target, { force: true });
    return target;
  }
}
