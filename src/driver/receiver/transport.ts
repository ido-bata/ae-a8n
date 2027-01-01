/**
 * The opt-in in-AE receiver transport (Issue #728).
 *
 * A `HostTransport` that delivers each entry script to a running
 * After Effects through the product-bundled AEGP receiver plug-in
 * (`receiver`): the driver publishes a job file into the
 * private receiver channel, the plug-in claims it on the AE main
 * thread, runs the entry script via `AEGP_ExecuteScript`, and the
 * entry script writes the result envelope exactly as it does on the
 * script-invocation lane.
 *
 * This transport never launches After Effects on the attached route
 * and never owns a process there: the host is always "attached".
 * Attached delivery is implemented on macOS and Windows (#761);
 * `available()` is false elsewhere and `launch()` refuses with a
 * typed error rather than falling back to another transport. The
 * owned-instance route (`ownedInstance`) runs on macOS (`open -n`)
 * and Windows (kill-on-close Job Object, #730); elsewhere `launch()`
 * refuses it up front.
 *
 * Delivery proof lives in the plug-in's per-request state record
 * (`outbox/<id>.state.json`): `claimed` means the script reached the
 * host, `done`/`refused`/`expired` are terminal. A job still pending
 * at the caller's deadline was never sent; a claimed job whose
 * result never arrives is UNKNOWN, exactly like the dispatcher lane.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { basename, dirname, join } from "node:path";

import { HostUnavailableError } from "../core.js";
import { errorMessage } from "../../errors.js";
import {
  assertDispatchBudget,
  IN_AE_RECEIVER_KIND,
  ScriptNotSentError,
  type HostAttestation,
  type HostOwnership,
  type HostState,
  type HostTransport,
  type InvokeOptions,
  type OwnedProcess,
  type PendingLaunch,
} from "../transport.js";
import {
  psProcesses,
  windowsProcessesAsync,
  windowsSameInstall,
  type HostProcess,
} from "../hosts/host-processes.js";
import { resolveInstall } from "../hosts/install-path.js";
import type { MacSession } from "../runtime/mac-session.js";
import {
  launchOwnedReceiverInstance,
  ownedReceiverChannelDir,
  terminateOwnedReceiverInstance,
} from "./instance.js";
import {
  recordOwnedReceiverProcess,
  resolveProvenOwned,
  startOwnedInstanceWatchdog,
  type OwnedWatchdog,
} from "./owned-watchdog.js";
import {
  bindReceiverChannelTarget,
  defaultReceiverChannelDir,
  heartbeatMatches,
  isReceiverJobTerminal,
  prepareReceiverChannel,
  publishReceiverJob,
  readReceiverArtifactManifest,
  readReceiverChannelMeta,
  readReceiverHeartbeat,
  readReceiverJobStatus,
  readReceiverLedger,
  receiverJobPath,
  receiverRuntimePlatform,
  removeReceiverLedgerEntry,
  renewReceiverLease,
  releaseReceiverLease,
  revokeReceiverChannel,
  rotateReceiverChannel,
  upsertReceiverLedgerEntry,
  type PreparedReceiverChannel,
  type ReceiverArtifactManifest,
  type ReceiverHeartbeat,
  type ReceiverLedgerEntry,
} from "./channel.js";

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENTRY_SUFFIX = ".entry.jsx";

/** Grace added to the caller's deadline before a job may expire unclaimed. */
const EXPIRY_GRACE_MS = 2_000;
/** How long `close()` waits for the plug-in to stop claiming after revoke. */
const REVOKE_GRACE_MS = 2_000;
/** Heartbeat freshness window; the plug-in ticks ~100 ms. */
const HEARTBEAT_STALE_MS = 5_000;
/**
 * How long an in-flight job may sit past its own expiry before the
 * transport stops trusting the channel (#730/#740). A claimed job that
 * never reaches a channel-bound terminal record — or whose result
 * envelope never validates — by then is UNRECOVERED: the session
 * quarantines rather than let the next request overlap a script that
 * may still be running inside AE.
 */
const IN_FLIGHT_DROP_GRACE_MS = 60_000;
/**
 * Bounded window between quarantine and the owned-instance stop (#752):
 * a terminal record that lands just after the drop deadline still
 * proves recovery and cancels the stop. Past it, the owned route
 * reclaims its dedicated process — the whole point of owning it.
 */
const OWNED_QUARANTINE_STOP_GRACE_MS = 2_000;
/** How often the session renews its channel lease while alive. */
const LEASE_RENEW_MS = 5_000;
/**
 * Process-census cache window (#761 audit). The Windows census is a
 * PowerShell spawn; steady-state readers (publish, ledger reconcile,
 * owner-gone proofs) must observe it without parking the event loop,
 * so the transport keeps the last completed snapshot and refreshes it
 * asynchronously. Two seconds bounds staleness: a cached "alive" can
 * only delay a gone-proof (fail closed), never invent one.
 */
const CENSUS_CACHE_MS = 2_000;
/**
 * Bounded settle window during disconnect (#740): the plug-in writes
 * the terminal record just after the result envelope, so a single
 * pump can miss it. Wait briefly for late evidence to clear the
 * ledger — entries still unproven stay for the next launch's
 * reconcile.
 */
const SETTLE_GRACE_MS = 1_000;
const SETTLE_POLL_MS = 50;
/** Consecutive identical foreign-instance heartbeats proving a generation change. */
const GENERATION_STABLE_SAMPLES = 5;
const GENERATION_SAMPLE_MS = 150;

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * What the transport can prove about its own outstanding work (#740).
 * `ae-test`'s RouteGate consumes this instead of inferring recovery
 * from `quarantine() === null`.
 */
export type ReceiverClosureVerdict =
  | { readonly kind: "clean" }
  | { readonly kind: "in-flight"; readonly id: string }
  | { readonly kind: "quarantined"; readonly id: string; readonly reason: string }
  | {
      readonly kind: "reclaim-failed";
      readonly pid: number | null;
      readonly reason: string;
    }
  | {
      readonly kind: "unresolved";
      readonly entries: readonly Pick<
        ReceiverLedgerEntry,
        "id" | "channel" | "instance" | "phase"
      >[];
    };

export type InAeReceiverTransportOptions = {
  /** Channel root; defaults to `~/.ae-a8n/receiver`. */
  readonly channelDir?: string;
  /** Pin the session to one receiver instance (heartbeat `instance`). */
  readonly expectedInstance?: string;
  /** Pin the session to one AE version ("26.5" / "26.5.3"). */
  readonly expectedAeVersion?: string;
  /**
   * Path to the `A8NReceiver.artifact.json` manifest build.sh emits
   * (#729). When set, launch() refuses unless the answering plug-in's
   * heartbeat proves it is exactly that artifact: same os/arch/
   * protocol, same pluginVersion, and the same executable SHA-256 the
   * plug-in recomputes at runtime.
   */
  readonly pluginArtifact?: string;
  /**
   * Start a dedicated After Effects instance for this session (#742):
   * `open -n -g` with `AE_A8N_RECEIVER_CHANNEL` pointed at a private
   * channel root, so the user's own After Effects and its plug-in are
   * never touched. The spawned process is census-attributed and reported
   * as `ownedProcess`; `close()` terminates it. Requires a private
   * `channelDir` — the default shared root is refused, because two live
   * plug-ins on one channel is exactly the contention this option
   * exists to avoid. macOS (`open -n`) and Windows (Job Object) only.
   */
  readonly ownedInstance?: boolean;
  /** After Effects install override forwarded to the instance launcher. */
  readonly aeInstallDir?: string;
  /**
   * Orphan-reclaim watchdog for the owned instance (#744). `open -n`
   * starts AE outside this process's children, so a detached helper
   * watches the owner pid and reclaims the owned pid if the caller dies
   * mid-launch or mid-session. Pass `false` to disable, or an object to
   * tune the backstop deadline. The watchdog starts only on the real
   * spawn path — a `spawnInstance` test seam owns its own lifecycle.
   */
  readonly ownedWatchdog?: false | { readonly deadlineMs?: number };
};

/**
 * Test-only seams for `InAeReceiverTransport` (#761 audit). These are
 * deliberately NOT part of `InAeReceiverTransportOptions` and are not
 * re-exported from the package entry point: `platform`/`arch` would
 * otherwise let a caller claim an unqualified pair, `processes` would
 * fabricate the census an identity proof depends on, and the timing
 * knobs would shrink the deadlines that are part of the product
 * contract. In-repo tests import this type from the module path.
 */
export interface InAeReceiverTransportSeams {
  /** Injected for tests. */
  readonly platform?: NodeJS.Platform;
  /** Process arch override for tests (artifact attestation input). */
  readonly arch?: string;
  readonly now?: () => number;
  readonly sleep?: Sleep;
  readonly heartbeatStaleMs?: number;
  readonly revokeGraceMs?: number;
  /** Test hook: shrink the unrecovered-job grace (#730). */
  readonly inFlightDropGraceMs?: number;
  /** Test hook: shrink the publish-side expiry grace. */
  readonly expiryGraceMs?: number;
  /** Test hook: shrink the post-quarantine owned stop window (#752). */
  readonly ownedStopGraceMs?: number;
  /** GUI session the instance is spawned into (test seam). */
  readonly guiSession?: () => MacSession | null;
  /** Process census (test seam). */
  readonly processes?: () => readonly HostProcess[];
  /** Instance spawn/terminate seams (tests). */
  readonly spawnInstance?: typeof launchOwnedReceiverInstance;
  readonly terminateInstance?: typeof terminateOwnedReceiverInstance;
  /** Heartbeat wait budget; owned cold starts get a longer default. */
  readonly heartbeatWaitMs?: number;
  /** Watchdog spawn seam (tests). */
  readonly startWatchdog?: typeof startOwnedInstanceWatchdog;
}

function aeVersionParts(version: string): number[] {
  const parts = version.split(".").map((p) => Number(p));
  if (parts.some((p) => !Number.isInteger(p) || p < 0)) {
    throw new Error(`cannot parse AE version ${JSON.stringify(version)}`);
  }
  return parts;
}

/** Prefix comparison at the heartbeat's own precision (same rule as the dispatcher). */
function aeVersionMatches(answering: string, expected: readonly number[]): boolean {
  const parts = aeVersionParts(answering);
  const n = Math.min(expected.length, parts.length);
  for (let i = 0; i < n; i++) {
    if (parts[i] !== expected[i]) return false;
  }
  return true;
}

export class InAeReceiverTransport implements HostTransport {
  readonly kind = IN_AE_RECEIVER_KIND;
  /**
   * The plug-in enforces the session marker through the same host
   * script (`session.adopt` / `session.require`), so the driver may
   * use it exactly like the dispatcher lane.
   */
  readonly verifiesDestination = true;

  readonly #platform: NodeJS.Platform;
  readonly #arch: string;
  readonly #now: () => number;
  readonly #sleep: Sleep;
  readonly #heartbeatStaleMs: number;
  readonly #revokeGraceMs: number;
  readonly #inFlightDropGraceMs: number;
  readonly #expiryGraceMs: number;
  readonly #ownedStopGraceMs: number;
  readonly #channelDir: string | undefined;
  readonly #ownedInstance: boolean;
  readonly #aeInstallDir: string | undefined;
  readonly #guiSession: (() => MacSession | null) | undefined;
  readonly #processes: (() => readonly HostProcess[]) | undefined;
  readonly #spawnInstance: typeof launchOwnedReceiverInstance;
  readonly #terminateInstance: typeof terminateOwnedReceiverInstance;
  readonly #heartbeatWaitMs: number | undefined;
  readonly #ownedWatchdog: false | { readonly deadlineMs?: number } | undefined;
  readonly #startWatchdog: typeof startOwnedInstanceWatchdog;
  readonly #customWatchdog: boolean;
  readonly #spawnIsDefault: boolean;
  #watchdog: OwnedWatchdog | null = null;
  readonly #expectedInstance: string | undefined;
  readonly #expectedAeVersionParts: readonly number[] | undefined;
  readonly #pluginArtifact: string | undefined;
  #artifact: ReceiverArtifactManifest | null = null;
  #attestedPlugin: { pluginVersion: string | null; buildSha256: string | null } | null = null;

  #prepared: PreparedReceiverChannel | null = null;
  #boundInstance: string | null = null;
  #closed = false;
  /** Channel root survives disconnect so the ledger stays reachable. */
  #channelRoot: string | null = null;
  #inFlight: { readonly id: string; readonly dropAt: number; readonly resultPath: string } | null = null;
  /**
   * Jobs whose validated result envelope landed but whose
   * channel-bound terminal record has not (#766): the ledger entry
   * stays until the terminal record proves host-side completion —
   * the envelope alone never settles it. The pump stays armed while
   * any entry waits; a following job can add another waiter before
   * the earlier terminal lands.
   */
  #awaitingTerminal: { readonly id: string; readonly channel: string }[] = [];
  /**
   * Set when stopping the owned instance could not be confirmed
   * (#766): the process may still be running, so #ownedProcess is
   * retained as live evidence, the closure verdict reports
   * reclaim-failed, and the next owned launch refuses until the
   * census proves the pid gone or a terminate succeeds.
   */
  #ownedReclaimFailed: string | null = null;
  /**
   * Set when an in-flight job outlived its recovery grace without a
   * terminal record (#730/#740). While set, `invoke` refuses: a script
   * that may still be running inside AE must never overlap the next
   * request. Cleared only by proven recovery — the job's channel-bound
   * terminal record, or a new plug-in generation proven stable.
   */
  #quarantined: {
    readonly id: string;
    readonly reason: string;
    readonly instance: string;
    readonly channel: string;
    readonly resultPath: string;
  } | null = null;
  #pump: NodeJS.Timeout | null = null;
  #leaseTimer: NodeJS.Timeout | null = null;
  #ownedProcess: OwnedProcess | null = null;
  #ownedStopTimer: NodeJS.Timeout | null = null;

  constructor(
    options: InAeReceiverTransportOptions & InAeReceiverTransportSeams = {},
  ) {
    this.#platform = options.platform ?? process.platform;
    this.#arch = options.arch ?? process.arch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#heartbeatStaleMs = options.heartbeatStaleMs ?? HEARTBEAT_STALE_MS;
    this.#revokeGraceMs = options.revokeGraceMs ?? REVOKE_GRACE_MS;
    this.#inFlightDropGraceMs = options.inFlightDropGraceMs ?? IN_FLIGHT_DROP_GRACE_MS;
    this.#expiryGraceMs = options.expiryGraceMs ?? EXPIRY_GRACE_MS;
    this.#ownedStopGraceMs = options.ownedStopGraceMs ?? OWNED_QUARANTINE_STOP_GRACE_MS;
    this.#channelDir = options.channelDir;
    this.#ownedInstance = options.ownedInstance === true;
    this.#aeInstallDir = options.aeInstallDir;
    this.#guiSession = options.guiSession;
    this.#processes = options.processes;
    this.#spawnInstance = options.spawnInstance ?? launchOwnedReceiverInstance;
    this.#terminateInstance = options.terminateInstance ?? terminateOwnedReceiverInstance;
    this.#heartbeatWaitMs = options.heartbeatWaitMs;
    this.#ownedWatchdog = options.ownedWatchdog;
    this.#startWatchdog = options.startWatchdog ?? startOwnedInstanceWatchdog;
    this.#customWatchdog = options.startWatchdog !== undefined;
    this.#spawnIsDefault = options.spawnInstance === undefined;
    this.#expectedInstance = options.expectedInstance;
    this.#pluginArtifact = options.pluginArtifact;
    this.#expectedAeVersionParts =
      options.expectedAeVersion === undefined
        ? undefined
        : aeVersionParts(options.expectedAeVersion);
  }

  /* -------------------------------------------------------- channel */

  #requirePlatform(): void {
    if (this.#platform !== "darwin" && this.#platform !== "win32") {
      throw new HostUnavailableError(
        `the in-AE receiver plug-in is built for macOS and Windows only ` +
          `(platform ${this.#platform}); there is no fallback transport`,
      );
    }
    if (receiverRuntimePlatform(this.#platform, this.#arch) === null) {
      // Unqualified platform/arch pairs (win32/arm64, …) are refused
      // before any channel or census work (#761 audit): there is no
      // measured plug-in for them and no manifest can attest one.
      throw new HostUnavailableError(
        `the in-AE receiver plug-in has no qualified build for ` +
          `${this.#platform}/${this.#arch}; there is no fallback transport`,
      );
    }
  }

  /**
   * The process census for this platform (#761): `windowsProcesses()`
   * on win32 (AfterFX.exe + kernel creation-time identity), `ps` on
   * macOS. An injected `processes` seam wins on both and is always
   * read live — tests mutate the seam between phases.
   *
   * The default census is observed asynchronously (#761 audit): the
   * sync `windowsProcesses` spawn could park the caller's event loop
   * for the whole PowerShell timeout inside heartbeat/ledger/publish
   * paths. `#censusAsync` refreshes a short-lived snapshot; sync
   * readers only ever see a fresh completed observation.
   */
  #censusCache: { at: number; list: readonly HostProcess[] } | null = null;
  #censusInflight: Promise<readonly HostProcess[]> | null = null;

  async #censusAsync(): Promise<readonly HostProcess[]> {
    if (this.#processes !== undefined) return this.#processes();
    const cached = this.#censusCache;
    if (cached !== null && Date.now() - cached.at < CENSUS_CACHE_MS) {
      return cached.list;
    }
    if (this.#censusInflight !== null) return this.#censusInflight;
    const inflight = (async () => {
      const list =
        this.#platform === "win32" ? await windowsProcessesAsync() : psProcesses();
      this.#censusCache = { at: Date.now(), list };
      return list;
    })();
    this.#censusInflight = inflight;
    try {
      return await inflight;
    } finally {
      this.#censusInflight = null;
    }
  }

  /** Fire-and-forget refresh for the pump; failures keep the old snapshot. */
  #maybeRefreshCensus(): void {
    if (this.#processes !== undefined || this.#closed) return;
    if (this.#censusInflight !== null) return;
    const cached = this.#censusCache;
    if (cached !== null && Date.now() - cached.at < CENSUS_CACHE_MS) return;
    void this.#censusAsync().catch(() => {
      // A failed census leaves the previous snapshot; readers treat
      // staleness as unreadable and fail closed.
    });
  }

  /**
   * Synchronous census read. The injected seam is live; the default
   * path returns only a fresh completed observation — win32 has no
   * synchronous fallback because the PowerShell spawn is exactly the
   * stall the audit forbids. Darwin keeps `ps` (cheap, synchronous).
   */
  #census(): readonly HostProcess[] {
    if (this.#processes !== undefined) return this.#processes();
    if (this.#platform === "win32") {
      const cached = this.#censusCache;
      if (cached === null || Date.now() - cached.at >= CENSUS_CACHE_MS) {
        throw new Error("the Windows process census has no fresh observation");
      }
      return cached.list;
    }
    return psProcesses();
  }

  #requirePrepared(): PreparedReceiverChannel {
    if (this.#prepared === null) {
      throw new Error("receiver channel is not prepared");
    }
    return this.#prepared;
  }

  #heartbeat(): ReceiverHeartbeat | null {
    const prepared = this.#prepared;
    if (prepared === null) return null;
    const beat = readReceiverHeartbeat(prepared.root);
    if (beat === null || !heartbeatMatches(beat, prepared)) return null;
    if (this.#now() - beat.lastTick > this.#heartbeatStaleMs) return null;
    return beat;
  }

  /**
   * Refuses to deliver when the channel's answering receiver is no
   * longer the instance this session bound to, or when channel.json
   * was re-prepared underneath the session (token rotation).
   */
  #assertTargetCurrent(): void {
    const prepared = this.#requirePrepared();
    const meta = readReceiverChannelMeta(prepared.root);
    if (
      meta === null ||
      meta.channel !== prepared.channel ||
      meta.token !== prepared.token ||
      meta.revoked === true
    ) {
      throw new ScriptNotSentError(
        "the receiver channel was revoked or re-prepared; the request was not sent",
      );
    }
    const beat = readReceiverHeartbeat(prepared.root);
    if (
      beat !== null &&
      heartbeatMatches(beat, prepared) &&
      this.#boundInstance !== null &&
      beat.instance !== this.#boundInstance
    ) {
      throw new ScriptNotSentError(
        `the answering receiver is now instance ${beat.instance}, not the ` +
          `${this.#boundInstance} this session bound to; the request was not sent`,
      );
    }
  }

  /* -------------------------------------------------------- launch */

  available(): Promise<boolean> {
    // OS gate AND canonical arch qualification (#761 audit): an
    // unmapped platform/arch pair (win32/arm64, linux, …) is not
    // merely unattested — there is no measured plug-in for it, so
    // availability itself is false rather than a launch-time surprise.
    return Promise.resolve(
      (this.#platform === "darwin" || this.#platform === "win32") &&
        receiverRuntimePlatform(this.#platform, this.#arch) !== null,
    );
  }

  /**
   * "Launch" for this transport means bind: prepare the channel and
   * wait for a live receiver heartbeat. It never starts After Effects
   * — the plug-in must already be loaded in a running instance.
   */
  async launch(): Promise<void> {
    this.#requirePlatform();
    if (this.#closed) {
      throw new HostUnavailableError("the in-AE receiver transport is closed");
    }
    if (
      this.#ownedInstance &&
      this.#platform !== "darwin" &&
      this.#platform !== "win32"
    ) {
      // The owned route is `open -n` + census attribution on macOS and
      // a kill-on-close Job Object on Windows (#730). Refuse before
      // preparing a channel the owned path cannot use.
      throw new HostUnavailableError(
        `owned receiver instances are implemented on macOS and Windows ` +
          `(platform ${this.#platform}); the attached route is unaffected`,
      );
    }
    if (this.#platform === "win32" && this.#pluginArtifact === undefined) {
      // #761 audit: the Windows route never operates an unattested
      // plug-in — the product manifest is mandatory, not optional.
      throw new HostUnavailableError(
        "the Windows in-AE receiver route requires transport.pluginArtifact " +
          "(the A8NReceiver.artifact.json manifest the installer records); " +
          "there is no fallback transport",
      );
    }
    if (this.#platform === "win32" && this.#ownedInstance && this.#ownedWatchdog === false) {
      throw new HostUnavailableError("Windows owned receiver instances require the watchdog");
    }
    if (this.#ownedProcess !== null && this.#ownedReclaimFailed !== null) {
      // #766: a previous reclaim could not be confirmed — the owned
      // After Effects may still be running. Prove it gone (or stop it
      // now) before spawning another dedicated instance; otherwise the
      // failure evidence would be silently dropped here.
      const failure = await this.#reclaimOwned(this.#ownedProcess);
      if (failure !== null) {
        throw new HostUnavailableError(
          `the previously owned After Effects instance (pid ` +
            `${this.#ownedProcess.pid}) could not be reclaimed: ${failure}. ` +
            "Refusing to launch while it may still be running — verify the " +
            "process census and retry",
        );
      }
      this.#ownedProcess = null;
      this.#ownedReclaimFailed = null;
    }
    let channelDir = this.#channelDir;
    if (this.#ownedInstance) {
      if (channelDir !== undefined && resolvePath(channelDir) === resolvePath(defaultReceiverChannelDir())) {
        throw new HostUnavailableError(
          "ownedInstance requires a private channelDir — the default shared " +
            "channel root is refused because two live plug-ins on one " +
            "channel is the contention this option exists to avoid",
        );
      }
      channelDir = channelDir ?? ownedReceiverChannelDir();
    }
    this.#prepared = prepareReceiverChannel(channelDir);
    this.#channelRoot = this.#prepared.root;
    this.#boundInstance = null;
    this.#ownedProcess = null;
    this.#watchdog = null;
    this.#awaitingTerminal = [];
    this.#startLeaseRenewal();

    try {
      if (this.#ownedInstance) {
        // #766: a previous session's unconfirmed reclaim leaves
        // owned.json (or the heartbeat pid) naming a possibly-live
        // dedicated instance on this private channel. A new transport
        // must not treat that as success and spawn a second After
        // Effects onto the same channel — refuse while the proof
        // still resolves live. "gone" (dead or pid-recycled) and
        // "none" proceed normally.
        // Census failure degrades the check to "unproven", never
        // blocks the launch — the same contract the watchdog's owner
        // check uses (#766).
        let priorOwned: ReturnType<typeof resolveProvenOwned> = {
          status: "none",
        };
        try {
          priorOwned = resolveProvenOwned(
            this.#prepared.root,
            (this.#processes ?? (() => psProcesses()))(),
          );
        } catch {
          priorOwned = { status: "none" };
        }
        if (priorOwned.status === "live") {
          throw new HostUnavailableError(
            `a previously owned After Effects instance (pid ` +
              `${priorOwned.proof.pid}) is still running on this channel — ` +
              "refusing to spawn a second dedicated instance; close it or " +
              "let the orphan watchdog reclaim it first",
          );
        }
        // #748: arm the orphan watchdog BEFORE the spawn so a caller
        // that dies inside the spawn→attribute window still leaves a
        // reclaimer behind. The watchdog proves the owned pid from the
        // private channel root (owned.json / heartbeat pid), never
        // from a bare census diff.
        if (
          this.#ownedWatchdog !== false &&
          (this.#spawnIsDefault || this.#customWatchdog)
        ) {
          // Owner start time is best-effort identity evidence: a census
          // failure (e.g. no `ps` on Windows) degrades the watchdog's
          // owner check to bare liveness, never blocks arming.
          let ownerStartedAt = 0;
          try {
            ownerStartedAt =
              (await this.#censusAsync()).find((p) => p.pid === process.pid)
                ?.startedAt ?? 0;
          } catch {
            ownerStartedAt = 0;
          }
          let watchdog: OwnedWatchdog;
          const armId = randomUUID();
          try {
            watchdog = this.#startWatchdog({
              channelDir: this.#prepared.root,
              ownerPid: process.pid,
              ownerStartedAtMs: ownerStartedAt,
              platform: this.#platform,
              armId,
              ...(this.#ownedWatchdog !== undefined &&
              typeof this.#ownedWatchdog === "object" &&
              this.#ownedWatchdog.deadlineMs !== undefined
                ? { deadlineMs: this.#ownedWatchdog.deadlineMs }
                : {}),
            });
          } catch (error) {
            // #766: arming is a precondition, not best-effort — `open -n`
            // starts AE outside this process's children, so a spawn with
            // no reclaimer behind it can leak an After Effects process
            // the moment the caller dies. Refuse the launch instead.
            throw new HostUnavailableError(
              `could not arm the owned-instance watchdog: ${errorMessage(error)}; ` +
                "refusing to spawn an After Effects instance no reclaimer watches",
            );
          }
          this.#watchdog = watchdog;
          // #766: a returned pid is not proof the helper runs — spawn
          // can succeed while exec fails, and the helper can die before
          // its first poll. The helper's own readiness record is the
          // confirmation; an unconfirmed arm means NO reclaimer exists,
          // so the launch refuses before After Effects is spawned.
          let watchdogReady = false;
          try {
            watchdogReady =
              watchdog.pid !== undefined && (await watchdog.ready);
          } catch {
            watchdogReady = false;
          }
          if (!watchdogReady) {
            // Best-effort stop of the unconfirmed helper: it is our
            // detached child with no owned proof to act on yet.
            if (watchdog.pid !== undefined) {
              try {
                process.kill(watchdog.pid, "SIGKILL");
              } catch {
                /* already gone */
              }
            }
            throw new HostUnavailableError(
              "the owned-instance watchdog did not confirm it started " +
                "(no readiness record); refusing to spawn an After " +
                "Effects instance no reclaimer watches",
            );
          }
        }
        const spawnOptions = {
          channelDir: this.#prepared.root,
          ...(this.#aeInstallDir === undefined ? {} : { installDir: this.#aeInstallDir }),
          ...(this.#guiSession === undefined
            ? {}
            : { session: this.#guiSession() }),
          ...(this.#processes === undefined ? {} : { processes: this.#processes }),
          ...(this.#platform === "win32" && this.#watchdog?.pid !== undefined
            ? { watchdogPid: this.#watchdog.pid }
            : {}),
        };
        this.#ownedProcess = await this.#spawnInstance(spawnOptions);
        // #748: publish the attributed identity into the private
        // channel root so the watchdog can prove — and only prove —
        // this pid. #766: the record is NOT best-effort — without it
        // the detached reclaimer can never prove this instance, so a
        // write failure refuses delivery here. The catch below reclaims
        // the just-spawned process through the same identity-bound
        // path, and an unconfirmed reclaim keeps the evidence.
        try {
          recordOwnedReceiverProcess(this.#prepared.root, {
            pid: this.#ownedProcess.pid,
            startedAt: this.#ownedProcess.startedAt,
            executable: this.#ownedProcess.executable,
            ...(this.#ownedProcess.identity === undefined
              ? {}
              : { identity: this.#ownedProcess.identity }),
            ...(this.#ownedProcess.jobName === undefined
              ? {}
              : { jobName: this.#ownedProcess.jobName }),
            ...(this.#ownedProcess.jobBirthFileTime === undefined
              ? {}
              : { jobBirthFileTime: this.#ownedProcess.jobBirthFileTime }),
          });
        } catch (error) {
          throw new HostUnavailableError(
            `could not record the owned-instance identity: ${errorMessage(error)}; ` +
              "refusing to deliver on an instance no reclaimer can prove",
          );
        }
        // #746: bind the channel to the spawned process BEFORE the
        // heartbeat wait — until this write lands, channel.json names
        // no target and the plug-in contract is inert. The kernel
        // identity rides along on Windows so the plug-in's exact-match
        // check (#761/#730) has something to compare.
        bindReceiverChannelTarget(this.#requirePrepared(), {
          pid: this.#ownedProcess.pid,
          startedAt: this.#ownedProcess.startedAt,
          ...(this.#ownedProcess.identity === undefined
            ? {}
            : { identity: this.#ownedProcess.identity }),
        });
      } else {
        // #746: the attached route binds the channel to the ONE After
        // Effects process the census proves is running this install.
        // Zero candidates leaves the channel unbound — inert by
        // contract, and the heartbeat wait reports the honest
        // timeout. More than one is ambiguous: which instance the
        // caller meant cannot be proven, so launch refuses rather
        // than bind the wrong host. A census/install failure also
        // leaves the channel unbound rather than guessing.
        let target: { pid: number; startedAt: number; identity?: string } | null = null;
        try {
          const install = resolveInstall(
            this.#platform,
            this.#aeInstallDir === undefined ? {} : { installDir: this.#aeInstallDir },
          );
          const census = await this.#censusAsync();
          if (this.#platform === "win32") {
            // Windows image paths are install-scoped, not literal-equal
            // (#761 audit): only a PROVEN same-install process may be
            // bound. `windowsSameInstall` answers true/false/null —
            // null (empty ExecutablePath, unresolved 8.3 spelling,
            // unrecognized install shape) is undecidable, and an
            // undecidable candidate alongside or instead of a proven
            // one makes the selection unprovable: refuse rather than
            // silently attach to whatever answered first.
            const scoped = census
              .map((p) => ({ p, scope: windowsSameInstall(p.executable, install.executable) }))
              .filter((x) => x.scope !== false);
            const unknown = scoped.filter((x) => x.scope !== true);
            const proven = scoped.filter((x) => x.scope === true).map((x) => x.p);
            if (unknown.length > 0) {
              throw new HostUnavailableError(
                `the receiver channel cannot prove which After Effects ` +
                  `instance it may bind: ${unknown.length} census ` +
                  `candidate(s) have an undecidable image path ` +
                  `(pids ${unknown.map((x) => x.p.pid).join(", ")}) — ` +
                  "close or identify them, or the channel stays unbound",
              );
            }
            if (proven.length > 1) {
              throw new HostUnavailableError(
                `the receiver channel needs exactly one After Effects ` +
                  `target, but the process census found ${proven.length} ` +
                  `(pids ${proven.map((p) => p.pid).join(", ")}) — ` +
                  "close the extra instances or use ownedInstance",
              );
            }
            const only = proven[0];
            if (only !== undefined) {
              target = {
                pid: only.pid,
                startedAt: only.startedAt,
                ...(only.identity === undefined ? {} : { identity: only.identity }),
              };
            }
          } else {
            const candidates = census.filter(
              (p) => p.executable === install.executable,
            );
            if (candidates.length > 1) {
              throw new HostUnavailableError(
                `the receiver channel needs exactly one After Effects ` +
                  `target, but the process census found ${candidates.length} ` +
                  `(pids ${candidates.map((p) => p.pid).join(", ")}) — ` +
                  "close the extra instances or use ownedInstance",
              );
            }
            const only = candidates[0];
            if (only !== undefined) {
              target = { pid: only.pid, startedAt: only.startedAt };
            }
          }
        } catch (error) {
          if (error instanceof HostUnavailableError) throw error;
          target = null;
        }
        if (target !== null) {
          bindReceiverChannelTarget(this.#requirePrepared(), target);
        }
      }
      const waitMs = this.#heartbeatWaitMs ?? (this.#ownedInstance ? 90_000 : 15_000);
      const deadline = this.#now() + waitMs;
      let beat: ReceiverHeartbeat | null = null;
      for (;;) {
        beat = this.#heartbeat();
        if (beat !== null) break;
        if (this.#now() >= deadline) {
          throw new HostUnavailableError(
            this.#ownedInstance
              ? `no A8NReceiver heartbeat within ${Math.round(waitMs / 1000)}s on the owned ` +
                  "instance channel — the dedicated After Effects process did not " +
                  "load the plug-in (check the plug-in install and channel dir)"
              : "no A8NReceiver heartbeat within 15s — is the A8NReceiver plug-in " +
                  "installed in a running After Effects? (receiver/build.sh)",
          );
        }
        await this.#sleep(200);
      }

      this.#acceptHeartbeat(beat);
      this.#boundInstance = beat.instance;
      // #740: a previous owner may have left jobs whose host-side
      // completion was never proven. Verify each against the channel
      // records before this session is allowed to publish.
      this.#reconcileLedger();
    } catch (error) {
      this.#teardownChannel();
      if (this.#ownedProcess !== null) {
        // #766: the spawn already failed, but a lingering process is
        // only "handled" once termination is confirmed — an
        // unconfirmed outcome keeps #ownedProcess as evidence and is
        // retried/refused by the next launch.
        const owned = this.#ownedProcess;
        const failure = await this.#reclaimOwned(owned);
        if (failure === null) {
          this.#ownedProcess = null;
        } else {
          this.#ownedReclaimFailed = failure;
        }
      }
      throw error;
    }
  }

  /** The full identity proof a terminate call re-verifies before signalling. */
  #ownedExpected(owned: OwnedProcess): {
    startedAt: number;
    executable: string;
    identity?: string;
    jobName?: string;
    jobBirthFileTime?: string;
  } {
    return {
      startedAt: owned.startedAt,
      executable: owned.executable,
      ...(owned.identity === undefined ? {} : { identity: owned.identity }),
      ...(owned.jobName === undefined ? {} : { jobName: owned.jobName }),
      ...(owned.jobBirthFileTime === undefined
        ? {}
        : { jobBirthFileTime: owned.jobBirthFileTime }),
    };
  }

  /**
   * Identity-bound terminate of the owned instance (#766). Returns
   * null when the census proves the process gone ("already-gone",
   * "terminated", "killed"); otherwise a reason string — "still-
   * running" is an outcome, not an error to swallow, and a thrown
   * terminate is equally unconfirmed. The expected payload carries the
   * full #730 proof (job name + birth FILETIME on Windows) so the
   * job-object reclaim path can bind the kill to the recorded
   * generation, never a recycled pid.
   */
  async #reclaimOwned(owned: OwnedProcess): Promise<string | null> {
    try {
      const result = await this.#terminateInstance(owned.pid, {
        processes: () => this.#census(),
        expected: this.#ownedExpected(owned),
      });
      return result.outcome === "still-running"
        ? `pid ${owned.pid} is still running after SIGTERM and SIGKILL`
        : null;
    } catch (error) {
      return `terminate failed: ${errorMessage(error)}`;
    }
  }

  #startLeaseRenewal(): void {
    this.#stopLeaseRenewal();
    this.#leaseTimer = setInterval(() => {
      if (this.#prepared !== null) renewReceiverLease(this.#prepared);
    }, LEASE_RENEW_MS);
    this.#leaseTimer.unref?.();
  }

  #stopLeaseRenewal(): void {
    if (this.#leaseTimer !== null) {
      clearInterval(this.#leaseTimer);
      this.#leaseTimer = null;
    }
  }

  /**
   * Release the channel side of a failed or finished session: revoke
   * (generation-CAS, so a newer owner's channel is never clobbered),
   * release the lease, stop renewal. The unresolved ledger is NOT
   * touched — it is the durable record the next launch reconciles.
   */
  #teardownChannel(): void {
    this.#stopLeaseRenewal();
    this.#stopPump();
    this.#cancelOwnedStop();
    const prepared = this.#prepared;
    this.#prepared = null;
    this.#boundInstance = null;
    this.#inFlight = null;
    this.#awaitingTerminal = [];
    this.#quarantined = null;
    if (prepared === null) return;
    try {
      revokeReceiverChannel(prepared);
    } catch {
      // Revocation is best-effort: a missing channel.json already
      // means the plug-in claims nothing.
    }
    releaseReceiverLease(prepared);
  }

  /**
   * Pins and attestation shared by launch() and requalify() (#729/#730):
   * record the reported plug-in identity, then refuse on instance /
   * aeVersion pin mismatch or artifact-attestation failure.
   */
  #acceptHeartbeat(beat: ReceiverHeartbeat): void {
    this.#attestedPlugin = {
      pluginVersion: beat.pluginVersion ?? null,
      buildSha256: beat.buildSha256 ?? null,
    };
    if (this.#expectedInstance !== undefined && beat.instance !== this.#expectedInstance) {
      throw new HostUnavailableError(
        `the answering receiver is instance ${beat.instance}, not the pinned ` +
          `${this.#expectedInstance}: refusing to operate a different After Effects`,
      );
    }
    if (
      this.#expectedAeVersionParts !== undefined &&
      beat.aeVersion !== undefined &&
      !aeVersionMatches(beat.aeVersion, this.#expectedAeVersionParts)
    ) {
      throw new HostUnavailableError(
        `the answering receiver reports AE ${beat.aeVersion}, not the pinned ` +
          `${this.#expectedAeVersionParts.join(".")}: refusing to operate a different install`,
      );
    }
    if (this.#pluginArtifact !== undefined) {
      this.#assertArtifact(beat);
    }
  }

  /**
   * Artifact attestation (#729): the manifest build.sh emitted must
   * name this os/arch/protocol, and the heartbeat must prove the
   * answering plug-in IS that artifact — same pluginVersion, same
   * arch, and the executable digest the plug-in recomputes at runtime.
   * A pre-#729 plug-in reports none of these and is refused.
   */
  #assertArtifact(beat: ReceiverHeartbeat): void {
    if (this.#artifact === null) {
      if (this.#pluginArtifact === undefined) return;
      this.#artifact = readReceiverArtifactManifest(this.#pluginArtifact);
    }
    const manifest = this.#artifact;
    // Canonical mapping (#761): the manifest speaks build vocabulary
    // ("windows"/"x86_64"), this runtime speaks process vocabulary
    // ("win32"/"x64") — receiverRuntimePlatform is the one table that
    // translates, and anything outside it is unqualified.
    const expected = receiverRuntimePlatform(this.#platform, this.#arch);
    if (
      expected === null ||
      manifest.os !== expected.os ||
      manifest.arch !== expected.arch
    ) {
      throw new HostUnavailableError(
        `the receiver artifact targets ${manifest.os}/${manifest.arch}, ` +
          `not ${expected === null ? `${this.#platform}/${this.#arch} (unqualified)` : `${expected.os}/${expected.arch}`}: ` +
          "refusing to operate it",
      );
    }
    if (
      beat.pluginVersion !== manifest.pluginVersion ||
      beat.arch !== manifest.arch ||
      beat.buildSha256 !== manifest.executableSha256
    ) {
      throw new HostUnavailableError(
        "the answering receiver does not attest the expected A8NReceiver " +
          `artifact (plugin ${beat.pluginVersion ?? "unknown"} vs ` +
          `${manifest.pluginVersion}, build ${beat.buildSha256 ?? "unreported"} vs ` +
          `${manifest.executableSha256}): refusing to operate an unattested plug-in`,
      );
    }
  }

  async awaitScriptable(timeoutMs: number): Promise<boolean> {
    const deadline = this.#now() + timeoutMs;
    for (;;) {
      if (this.#heartbeat() !== null) return true;
      if (this.#now() >= deadline) return false;
      await this.#sleep(Math.min(200, Math.max(10, deadline - this.#now())));
    }
  }

  /* ------------------------------------------------------------ invoke */

  /**
   * Session layout contract (same as the dispatcher lane): the entry
   * script is `<sessionRoot>/staging/<id>.entry.jsx`, the request is
   * `<sessionRoot>/inbox/<id>.request.json`, the result is
   * `<sessionRoot>/outbox/<id>.result.json`.
   */
  #pathsFromEntry(entryScriptPath: string): {
    requestPath: string;
    resultPath: string;
    id: string;
  } {
    const stagingDir = dirname(entryScriptPath);
    const sessionRoot = dirname(stagingDir);
    const id = basename(entryScriptPath, ENTRY_SUFFIX);
    if (!REQUEST_ID_RE.test(id)) {
      throw new ScriptNotSentError(`unrecognised receiver entry script name: ${entryScriptPath}`);
    }
    return {
      id,
      requestPath: join(sessionRoot, "inbox", `${id}.request.json`),
      resultPath: join(sessionRoot, "outbox", `${id}.result.json`),
    };
  }

  async invoke(entryScriptPath: string, options: InvokeOptions = {}): Promise<void> {
    await this.#publish(entryScriptPath, options);
  }

  async #publish(entryScriptPath: string, options: InvokeOptions): Promise<void> {
    this.#requirePlatform();
    assertDispatchBudget(options);
    if (this.#closed) {
      throw new Error("in-AE receiver transport is closed");
    }
    if (this.#quarantined !== null) {
      // A late result may have landed since the last pump; check before
      // refusing so a recovered session is not held hostage by timing.
      this.#pumpOnce();
    }
    if (this.#quarantined !== null) {
      // #730: an unrecovered job may still be running inside AE — no
      // new request is published until requalify() proves recovery.
      throw new ScriptNotSentError(
        `the in-AE receiver is quarantined: ${this.#quarantined.reason}; ` +
          "the request was not sent — call requalify() after the host recovers",
      );
    }
    if (this.#inFlight !== null) {
      // Settle check first: the driver resolves a call the moment the
      // result file exists, which can precede the plug-in's terminal
      // state record by a pump interval — refusing here would bounce a
      // legitimate next request off a job that already answered.
      this.#pumpOnce();
    }
    if (this.#inFlight !== null) {
      // One job in flight per session: a second publish while one is
      // unanswered is refused before it is ever written.
      throw new ScriptNotSentError(
        `the in-AE receiver already has request ${this.#inFlight.id} in flight`,
      );
    }
    const prepared = this.#requirePrepared();
    this.#assertTargetCurrent();
    const paths = this.#pathsFromEntry(entryScriptPath);

    let request: Record<string, unknown>;
    try {
      request = JSON.parse(readFileSync(paths.requestPath, "utf-8")) as Record<string, unknown>;
    } catch (error) {
      throw new ScriptNotSentError(
        `cannot read the request the driver wrote: ${errorMessage(error)}`,
      );
    }
    if (request["v"] !== 1 || request["id"] !== paths.id) {
      throw new ScriptNotSentError("the driver's request envelope does not match its entry script");
    }

    // The entry script IS the payload: the plug-in runs it through
    // AEGP_ExecuteScript, so the job carries the script text plus the
    // digest the plug-in re-verifies before claiming.
    let script: string;
    try {
      script = readFileSync(entryScriptPath, "utf-8");
    } catch (error) {
      throw new ScriptNotSentError(
        `cannot read the entry script the driver staged: ${errorMessage(error)}`,
      );
    }
    const scriptSha256 = createHash("sha256").update(script, "utf-8").digest("hex");

    // expiresAt is wall-clock for the plug-in's CLOCK_REALTIME check;
    // the driver's deadline is performance.now() monotonic. Convert
    // and add a small grace so a job claimed just past the caller's
    // budget still runs (that is the UNKNOWN the driver survives).
    const remainingMs =
      options.deadline === undefined
        ? 60_000
        : Math.max(0, options.deadline - performance.now());
    const expiresAt = Date.now() + remainingMs + this.#expiryGraceMs;

    const job = {
      v: 1,
      channel: prepared.channel,
      token: prepared.token,
      id: paths.id,
      method: typeof request["method"] === "string" ? request["method"] : "unknown",
      expiresAt,
      // The receiver instance this job is bound to (#740): a plug-in
      // in any other After Effects refuses it instead of executing a
      // job meant for this generation.
      instance: this.#boundInstance ?? "",
      script,
      scriptSha256,
      resultPath: paths.resultPath,
    };

    assertDispatchBudget(options);
    // Ledger first, job second (#740): an entry without a job file is
    // harmless (nothing was sent), a job without an entry would be
    // invisible to the next launch's reconciliation. The entry is bound
    // to the owning process identity (#750) so a later reconcile can
    // prove — never infer — that the generation ended.
    // The census observation is async on win32 (#761 audit): it can
    // take real time, so the deadline is re-verified after it and
    // after the ledger write — a budget that expired during the I/O
    // must produce ZERO sends, never a late publish. A census failure
    // degrades the owner binding to none (fail closed for later
    // generation-loss resolution) — it never blocks the send itself,
    // same as before the async split.
    let census: readonly HostProcess[] = [];
    try {
      census = await this.#censusAsync();
    } catch {
      census = [];
    }
    const owner = this.#ownerIdentity(census);
    const ledgerEntry: ReceiverLedgerEntry = {
      v: 1,
      id: paths.id,
      channel: prepared.channel,
      instance: this.#boundInstance ?? "",
      phase: "sent",
      recordedAt: Date.now(),
      resultPath: paths.resultPath,
      ...(owner === null
        ? {}
        : {
            ownerPid: owner.pid,
            ownerStartedAt: owner.startedAt,
            ...(owner.identity === undefined
              ? {}
              : { ownerIdentity: owner.identity }),
          }),
    };
    upsertReceiverLedgerEntry(prepared.root, ledgerEntry);
    // Send-side deadline recheck (#761 audit): the budget was asserted
    // before the census await and the ledger write; neither may let a
    // job publish after the caller's deadline — that would be a send
    // the caller already abandoned, i.e. an invisible resend risk.
    assertDispatchBudget(options);
    if (options.deadline !== undefined && performance.now() >= options.deadline) {
      removeReceiverLedgerEntry(prepared.root, paths.id, prepared.channel);
      throw new ScriptNotSentError(
        `the in-AE receiver publish missed the caller's deadline during ` +
          "census/ledger I/O; the request was not sent",
      );
    }
    try {
      publishReceiverJob(prepared, paths.id, job);
    } catch (error) {
      removeReceiverLedgerEntry(prepared.root, paths.id, prepared.channel);
      if (error instanceof HostUnavailableError && /already exists/.test(error.message)) {
        throw new ScriptNotSentError(error.message);
      }
      throw error;
    }

    this.#inFlight = {
      id: paths.id,
      // Past the job's own expiry plus the recovery grace: a plug-in
      // that never wrote a verdict must not wedge the session's
      // in-flight guard forever — but it quarantines rather than
      // silently freeing the slot (#730).
      dropAt: expiresAt + this.#inFlightDropGraceMs,
      resultPath: paths.resultPath,
    };
    this.#ensurePump();
  }

  /* -------------------------------------------------------- delivery */

  #ensurePump(): void {
    if (this.#pump !== null) return;
    this.#pump = setInterval(() => this.#pumpOnce(), 100);
    this.#pump.unref?.();
  }

  /**
   * The result envelope at `resultPath`, validated (#740): it must
   * parse and name THIS request. File existence alone is not proof —
   * a stale or foreign file at the path must not free the slot.
   */
  #resultEnvelopeMatches(resultPath: string, id: string): boolean {
    try {
      const raw = JSON.parse(readFileSync(resultPath, "utf-8")) as Record<string, unknown>;
      return raw.v === 1 && raw.id === id;
    } catch {
      return false;
    }
  }

  /**
   * The plug-in's terminal verdict for `id`, strictly (#740): the
   * state must be one of the known terminal values AND the record
   * must be bound to this channel. `claimed`, unknown strings, and
   * records without a channel binding are not terminal.
   */
  #terminalRecord(id: string, channel: string): boolean {
    const prepared = this.#prepared;
    if (prepared === null) return false;
    const status = readReceiverJobStatus(prepared, id);
    return (
      status !== null &&
      status.channel === channel &&
      isReceiverJobTerminal(status.state)
    );
  }

  #ledgerPhase(
    id: string,
    channel: string,
    phase: ReceiverLedgerEntry["phase"],
    resultPath?: string,
  ): void {
    const root = this.#channelRoot;
    if (root === null) return;
    try {
      const prior = readReceiverLedger(root).entries.find(
        (e) => e.id === id && e.channel === channel,
      );
      const kept = resultPath ?? prior?.resultPath;
      upsertReceiverLedgerEntry(root, {
        v: 1,
        id,
        channel,
        instance: this.#boundInstance ?? prior?.instance ?? "",
        phase,
        recordedAt: Date.now(),
        ...(kept === undefined ? {} : { resultPath: kept }),
        ...(prior?.ownerPid === undefined ? {} : { ownerPid: prior.ownerPid }),
        ...(prior?.ownerStartedAt === undefined
          ? {}
          : { ownerStartedAt: prior.ownerStartedAt }),
        ...(prior?.ownerIdentity === undefined
          ? {}
          : { ownerIdentity: prior.ownerIdentity }),
      });
    } catch {
      // The ledger is evidence, not a gate: a write failure must not
      // break delivery. The entry may be stale; reconcile fails closed.
    }
  }

  #ledgerClear(id: string, channel: string): void {
    const root = this.#channelRoot;
    if (root === null) return;
    try {
      removeReceiverLedgerEntry(root, id, channel);
    } catch {
      // Same contract as #ledgerPhase: best-effort bookkeeping.
    }
  }

  /**
   * Owned-route reclaim (#752): once a job is quarantined, the wedged
   * script may run inside AE forever. The dedicated instance exists
   * only for this session's jobs, so after a bounded late-terminal
   * window the transport stops it through the same identity-bound
   * path close() uses — pid + start time + executable re-verified
   * before every signal. Attached sessions never reach this: there is
   * no owned process to stop, and #730 forbids killing a user's AE.
   */
  #armOwnedStop(): void {
    if (this.#ownedProcess === null || this.#ownedStopTimer !== null) return;
    this.#ownedStopTimer = setTimeout(() => {
      this.#ownedStopTimer = null;
      void this.#stopOwnedForQuarantine();
    }, this.#ownedStopGraceMs);
    this.#ownedStopTimer.unref?.();
  }

  #cancelOwnedStop(): void {
    if (this.#ownedStopTimer !== null) {
      clearTimeout(this.#ownedStopTimer);
      this.#ownedStopTimer = null;
    }
  }

  async #stopOwnedForQuarantine(): Promise<void> {
    const owned = this.#ownedProcess;
    if (owned === null) return;
    // #766: clear the in-memory owner ONLY on confirmed reclamation.
    // A "still-running" outcome or a thrown terminate keeps
    // #ownedProcess as evidence and surfaces through closureVerdict()
    // as reclaim-failed instead of being swallowed here.
    const failure = await this.#reclaimOwned(owned);
    if (failure === null) {
      this.#ownedProcess = null;
      this.#ownedReclaimFailed = null;
    } else {
      this.#ownedReclaimFailed = failure;
    }
  }

  #pumpOnce(): void {
    this.#maybeRefreshCensus();
    if (this.#closed || this.#prepared === null) {
      this.#stopPump();
      return;
    }
    // #766: a result envelope frees the in-flight slot but does NOT
    // settle the ledger — only the channel-bound terminal record
    // proves the host-side script returned. Sweep every waiter whose
    // terminal record has now landed; the pump stays armed while any
    // entry still waits.
    this.#awaitingTerminal = this.#awaitingTerminal.filter((waiter) => {
      if (this.#terminalRecord(waiter.id, waiter.channel)) {
        this.#ledgerClear(waiter.id, waiter.channel);
        return false;
      }
      return true;
    });
    // Quarantine recovery (#730/#740): ONLY a channel-bound terminal
    // record proves the wedged script returned from ExecuteScript. A
    // result file alone is not enough — the plug-in writes the terminal
    // record after the script AND the fallback envelope are done, and
    // the record is what binds the verdict to this channel.
    if (this.#quarantined !== null) {
      if (this.#terminalRecord(this.#quarantined.id, this.#quarantined.channel)) {
        this.#ledgerClear(this.#quarantined.id, this.#quarantined.channel);
        this.#quarantined = null;
        this.#cancelOwnedStop();
      }
      if (
        this.#quarantined === null &&
        this.#inFlight === null &&
        this.#awaitingTerminal.length === 0
      ) {
        this.#stopPump();
      }
      return;
    }
    if (this.#inFlight === null) {
      if (this.#awaitingTerminal.length === 0) {
        this.#stopPump();
      }
      return;
    }
    const prepared = this.#prepared;
    const inFlight = this.#inFlight;
    // The validated result envelope means the entry script finished —
    // the driver resolves the moment it lands, which can precede the
    // plug-in's terminal write by a pump interval. The slot frees
    // now; the ledger entry stays until its terminal record lands
    // (#766).
    if (this.#resultEnvelopeMatches(inFlight.resultPath, inFlight.id)) {
      this.#inFlight = null;
      this.#awaitingTerminal.push({ id: inFlight.id, channel: prepared.channel });
      return;
    }
    const status = readReceiverJobStatus(prepared, inFlight.id);
    if (
      status !== null &&
      status.channel === prepared.channel &&
      status.state === "claimed"
    ) {
      this.#ledgerPhase(inFlight.id, prepared.channel, "claimed");
    }
    if (this.#terminalRecord(inFlight.id, prepared.channel)) {
      this.#inFlight = null;
      this.#ledgerClear(inFlight.id, prepared.channel);
      if (this.#awaitingTerminal.length === 0) {
        this.#stopPump();
      }
      return;
    }
    if (this.#now() >= inFlight.dropAt) {
      // Unrecovered (#730): claimed — or never even recorded — past
      // expiry plus the recovery grace, with no terminal record. The
      // script may still be running inside AE; quarantine the session
      // instead of letting the next request overlap it.
      this.#quarantined = {
        id: inFlight.id,
        reason:
          `job ${inFlight.id} had no channel-bound terminal record ` +
          `${this.#inFlightDropGraceMs}ms past its expiry`,
        instance: this.#boundInstance ?? "",
        channel: prepared.channel,
        resultPath: inFlight.resultPath,
      };
      this.#inFlight = null;
      this.#ledgerPhase(this.#quarantined.id, prepared.channel, "quarantined", this.#quarantined.resultPath);
      // The pump stays armed: it watches for the terminal record that
      // proves recovery — and on the owned route, arms the bounded
      // stop that reclaims the dedicated instance (#752).
      this.#armOwnedStop();
    }
  }

  /**
   * Exit quarantine (#730/#740). Returns true only on proven recovery:
   *
   *  - the quarantined job's channel-bound terminal record arrived —
   *    the same generation finished late and the session can continue; or
   *  - generation loss, proven two ways (#740): the heartbeat names a
   *    DIFFERENT receiver `instance` that stays stable across
   *    GENERATION_STABLE_SAMPLES consecutive fresh reads while the
   *    quarantined instance never reappears, AND after the channel
   *    rotates the new instance keeps heartbeating. A single foreign
   *    heartbeat is not proof — two live plug-ins flap state.json, and
   *    a recovering old generation must not be mistaken for loss.
   *
   * The channel is then rotated in place (generation-CAS) — new
   * channel id + token — and the session rebinds under the same pins
   * and artifact attestation as launch().
   *
   * Otherwise the transport stays quarantined and this returns false.
   */
  async requalify(timeoutMs = 30_000): Promise<boolean> {
    this.#requirePlatform();
    if (this.#closed) {
      throw new HostUnavailableError("the in-AE receiver transport is closed");
    }
    if (this.#quarantined === null) return true;
    const deadline = this.#now() + timeoutMs;
    const quarantined = this.#quarantined;
    const prepared = this.#requirePrepared();

    for (;;) {
      this.#pumpOnce();
      if (this.#quarantined === null) return true;

      const candidate = await this.#awaitForeignInstance(
        quarantined.instance,
        deadline,
      );
      if (candidate !== null) {
        // Generation loss proven: rotate credentials (CAS — refuses if
        // the channel already moved) and rebind to the stable instance.
        let rotated: PreparedReceiverChannel;
        try {
          rotated = rotateReceiverChannel(prepared);
        } catch {
          return false;
        }
        this.#prepared = rotated;
        this.#channelRoot = rotated.root;
        const rebound = await this.#awaitInstance(candidate, deadline);
        if (rebound === null) {
          // The candidate went quiet during rebind: keep the rotated
          // channel and stay quarantined; the next requalify re-samples.
          return false;
        }
        try {
          this.#acceptHeartbeat(rebound);
        } catch (error) {
          this.#quarantined = quarantined;
          throw error;
        }
        this.#boundInstance = rebound.instance;
        this.#ledgerClear(quarantined.id, quarantined.channel);
        this.#quarantined = null;
        this.#inFlight = null;
        this.#cancelOwnedStop();
        return true;
      }

      if (this.#now() >= deadline) return false;
      await this.#sleep(200);
    }
  }

  /**
   * Sample fresh heartbeats until one instance — different from
   * `excluded` — holds GENERATION_STABLE_SAMPLES consecutive reads.
   * Any read naming `excluded`, a foreign instance flap, or a stale
   * heartbeat resets the streak. Null on deadline.
   */
  async #awaitForeignInstance(
    excluded: string,
    deadline: number,
  ): Promise<string | null> {
    let candidate: string | null = null;
    let streak = 0;
    while (this.#now() < deadline) {
      const beat = this.#heartbeat();
      if (beat === null || beat.instance === excluded) {
        candidate = null;
        streak = 0;
      } else if (candidate === null || beat.instance !== candidate) {
        candidate = beat.instance;
        streak = 1;
      } else {
        streak++;
        if (streak >= GENERATION_STABLE_SAMPLES) return candidate;
      }
      await this.#sleep(GENERATION_SAMPLE_MS);
    }
    return null;
  }

  /**
   * After a channel rotation, wait for `instance` to heartbeat the NEW
   * channel consistently. Returns the last matching beat.
   */
  async #awaitInstance(
    instance: string,
    deadline: number,
  ): Promise<ReceiverHeartbeat | null> {
    let streak = 0;
    let last: ReceiverHeartbeat | null = null;
    while (this.#now() < deadline) {
      const beat = this.#heartbeat();
      if (beat !== null && beat.instance === instance) {
        streak++;
        last = beat;
        if (streak >= 3) return beat;
      } else {
        streak = 0;
      }
      await this.#sleep(GENERATION_SAMPLE_MS);
    }
    return streak > 0 ? last : null;
  }

  /* ------------------------------------------------ ledger reconcile */

  /**
   * The After Effects process this session's jobs belong to (#750):
   * the owned instance when there is one, otherwise the pid the
   * plug-in reports in its heartbeat (#748), with its census start
   * time when the process list can prove it. Null when neither
   * identity is available — the ledger entry then carries no owner
   * binding and can never be resolved by generation loss.
   */
  #ownerIdentity(census: readonly HostProcess[]): {
    readonly pid: number;
    readonly startedAt: number;
    readonly identity?: string;
  } | null {
    const owned = this.#ownedProcess;
    if (owned !== null) {
      return { pid: owned.pid, startedAt: owned.startedAt };
    }
    const beat = this.#heartbeat();
    if (beat === null || beat.pid === undefined) return null;
    const found = census.find((p) => p.pid === beat.pid);
    // The ledger contract accepts only the canonical unix-µs decimal
    // identity; a census row that cannot produce one binds no identity
    // (and therefore can never be resolved by generation loss).
    const identity =
      found?.identity !== undefined && /^\d{10,20}$/.test(found.identity)
        ? found.identity
        : undefined;
    return {
      pid: beat.pid,
      startedAt: found?.startedAt ?? 0,
      ...(identity === undefined ? {} : { identity }),
    };
  }

  /**
   * Independent proof that the process which owned a ledger entry is
   * gone (#750): the pid is absent from the census, or it was recycled
   * (same pid, different start time). A live pid — including one whose
   * plug-in heartbeat is frozen mid-job — is NOT gone. Entries without
   * an owner binding, an unreadable census, or an unproven start time
   * all fail closed.
   */
  #ownerProcessGone(entry: ReceiverLedgerEntry): boolean {
    const pid = entry.ownerPid;
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    let census: readonly HostProcess[];
    try {
      census = this.#census();
    } catch {
      return false;
    }
    const found = census.find((p) => p.pid === pid);
    if (found === undefined) return true;
    if (this.#platform === "win32") {
      // Kernel creation-time identity (#761): `sameProcess`
      // semantics — the exact unix-µs identity the census reported
      // when the entry was bound. A missing identity on either side
      // is unproven, never "close enough": fail closed.
      if (entry.ownerIdentity === undefined || found.identity === undefined) {
        return false;
      }
      return found.identity !== entry.ownerIdentity;
    }
    const startedAt = entry.ownerStartedAt;
    if (
      typeof startedAt === "number" &&
      Number.isFinite(startedAt) &&
      startedAt > 0
    ) {
      return Math.abs(found.startedAt - startedAt) > 1_000;
    }
    return false;
  }

  /**
   * Synchronous local evidence that a ledger entry is resolved (#766):
   * ONLY a channel-bound terminal record proves the host-side script
   * returned — a result envelope alone does not, because the plug-in
   * writes the terminal record after the script AND the envelope are
   * done, and a session that died between the two leaves completion
   * unproven. Generation loss and the pending-job rule need the async
   * reconcile path — they are NOT proven here.
   */
  #ledgerEntrySettled(entry: ReceiverLedgerEntry): boolean {
    const prepared = this.#prepared;
    if (prepared === null) return false;
    const status = readReceiverJobStatus(prepared, entry.id);
    return (
      status !== null &&
      status.channel === entry.channel &&
      isReceiverJobTerminal(status.state)
    );
  }

  /**
   * One ledger entry is resolved only by independent evidence (#740,
   * owner-bound since #750):
   *
   *  - local evidence (#ledgerEntrySettled): a channel-bound terminal
   *    record for its id — never the result envelope alone (#766);
   *  - a still-pending job file — the prepare that just ran rotated the
   *    credentials, so an unclaimed job can never execute; or
   *  - owning-process loss (#ownerProcessGone): the pid + start time
   *    the entry was bound to is dead or recycled in the census.
   *
   * Heartbeat absence is NOT proof: a plug-in frozen inside a running
   * job stops ticking while its process lives on, and a different
   * instance's healthy heartbeat says nothing about the old owner.
   * Anything unproven — claimed, unknown state, vanished records, a
   * live or unidentifiable owner — stays unresolved.
   */
  #ledgerEntryResolved(entry: ReceiverLedgerEntry): boolean {
    if (this.#ledgerEntrySettled(entry)) return true;
    const prepared = this.#requirePrepared();
    const status = readReceiverJobStatus(prepared, entry.id);
    const bound =
      status !== null && status.channel === entry.channel ? status : null;
    let jobPending = false;
    try {
      jobPending = existsSync(receiverJobPath(prepared, entry.id));
    } catch {
      jobPending = false;
    }
    if (bound === null && jobPending) return true;
    return this.#ownerProcessGone(entry);
  }

  /**
   * Drop ledger entries the local evidence already resolves (#740).
   * Returns how many entries remain. Used by the disconnect settle
   * window so a terminal record landing just after the result
   * envelope does not leave a stale "unresolved" verdict behind.
   */
  #settleLedgerOnce(): number {
    const root = this.#channelRoot;
    if (root === null) return 0;
    let ledger;
    try {
      ledger = readReceiverLedger(root);
    } catch {
      return -1;
    }
    let remaining = 0;
    for (const entry of ledger.entries) {
      if (this.#ledgerEntrySettled(entry)) {
        removeReceiverLedgerEntry(root, entry.id, entry.channel);
      } else {
        remaining++;
      }
    }
    return remaining;
  }

  /**
   * Verify every ledger entry from previous owners (#740). Resolved
   * entries are dropped; unresolved ones stay and fail the launch —
   * re-entry is refused until the owning generation is proven gone.
   */
  #reconcileLedger(): void {
    const prepared = this.#requirePrepared();
    const root = prepared.root;
    const ledger = readReceiverLedger(root);
    if (ledger.entries.length === 0) return;
    const unresolved = ledger.entries.filter(
      (entry) => !this.#ledgerEntryResolved(entry),
    );
    // Drop resolved entries: rewrite the ledger with only what remains.
    const keptIds = new Set(unresolved.map((e) => `${e.channel}${e.id}`));
    for (const entry of ledger.entries) {
      if (!keptIds.has(`${entry.channel}${entry.id}`)) {
        removeReceiverLedgerEntry(root, entry.id, entry.channel);
      }
    }
    if (unresolved.length > 0) {
      const detail = unresolved
        .map((e) => `${e.id} (instance ${e.instance || "unknown"}, ${e.phase})`)
        .join(", ");
      throw new HostUnavailableError(
        `the receiver channel has ${unresolved.length} unresolved job(s) ` +
          `from a previous session: ${detail}. Their host-side completion ` +
          "is unproven — reconcile after the owning After Effects generation " +
          "is gone, or let the plug-in reach a terminal record",
      );
    }
  }

  /** The quarantine record, or null when the session is usable. */
  quarantine(): { readonly id: string; readonly reason: string } | null {
    return this.#quarantined === null
      ? null
      : { id: this.#quarantined.id, reason: this.#quarantined.reason };
  }

  /**
   * Public closure evidence (#740): what this transport can prove
   * about outstanding work right now. `clean` requires no in-flight
   * job, no quarantine, AND no unresolved ledger entries on the root.
   */
  closureVerdict(): ReceiverClosureVerdict {
    if (!this.#closed && this.#prepared !== null) {
      this.#pumpOnce();
      // Sweep entries the local evidence already resolves so the
      // verdict reports what is genuinely unproven, not bookkeeping
      // that has simply not been pumped yet.
      this.#settleLedgerOnce();
    }
    if (this.#ownedReclaimFailed !== null) {
      // #766: the owned instance's reclamation was never confirmed —
      // a possibly-live After Effects outranks every other verdict,
      // including an unresolved quarantine inside it.
      return {
        kind: "reclaim-failed",
        pid: this.#ownedProcess?.pid ?? null,
        reason: this.#ownedReclaimFailed,
      };
    }
    if (this.#quarantined !== null) {
      return {
        kind: "quarantined",
        id: this.#quarantined.id,
        reason: this.#quarantined.reason,
      };
    }
    if (this.#inFlight !== null) {
      return { kind: "in-flight", id: this.#inFlight.id };
    }
    const root = this.#channelRoot;
    if (root !== null) {
      try {
        const entries = readReceiverLedger(root).entries.map((e) => ({
          id: e.id,
          channel: e.channel,
          instance: e.instance,
          phase: e.phase,
        }));
        if (entries.length > 0) return { kind: "unresolved", entries };
      } catch {
        // An unreadable ledger is itself unresolved evidence.
        return { kind: "unresolved", entries: [] };
      }
    }
    return { kind: "clean" };
  }

  #stopPump(): void {
    if (this.#pump !== null) {
      clearInterval(this.#pump);
      this.#pump = null;
    }
  }

  /* -------------------------------------------------------- HostTransport */

  /**
   * The ownership contract this transport was configured for, known
   * before launch: "owned" when `ownedInstance` will spawn a dedicated
   * After Effects, "attached" when it binds to an already-running one.
   * Route admission reads this to pick the qualified route — it cannot
   * be inferred from `ownership()`, which only reports the spawned
   * process after launch (ae-test #207).
   */
  ownershipMode(): "attached" | "owned" {
    return this.#ownedInstance ? "owned" : "attached";
  }

  ownership(): HostOwnership {
    if (this.#ownedProcess !== null) {
      return {
        kind: "owned",
        evidence:
          "the session spawned a dedicated After Effects instance " +
          `(pid ${this.#ownedProcess.pid}) for the receiver channel; ` +
          "the user's own After Effects processes were never targeted",
      };
    }
    return {
      kind: "attached",
      evidence:
        "the in-AE receiver never starts or owns an After Effects process; " +
        "the host was already running with the A8NReceiver plug-in loaded",
    };
  }

  pendingLaunch(): PendingLaunch | null {
    return null;
  }

  hostState(): HostState {
    return this.#heartbeat() === null ? "unknown" : "alive";
  }

  hostPid(): number | null {
    return this.#ownedProcess?.pid ?? null;
  }

  ownedProcess(): OwnedProcess | null {
    return this.#ownedProcess;
  }

  /** The orphan-reclaim helper armed for the owned instance, if any (#744). */
  ownedWatchdog(): OwnedWatchdog | null {
    return this.#watchdog;
  }

  attestation(): Partial<HostAttestation> {
    return {
      pid: this.#ownedProcess?.pid ?? null,
      ownedProcess: this.#ownedProcess,
      platform:
        this.#platform === "darwin" || this.#platform === "win32"
          ? { os: this.#platform, arch: this.#arch }
          : null,
      executionMode: "local",
      sessionUid: typeof process.getuid === "function" ? process.getuid() : null,
      sessionAsid: null,
      targetInstance: this.#boundInstance,
      requiresGuiDelivery: false,
      refusesConsoleTarget: null,
      receiverPlugin: this.#attestedPlugin,
    };
  }

  /** The receiver instance this session bound to, or null before launch. */
  boundInstance(): string | null {
    return this.#boundInstance;
  }

  /**
   * Settle the pump once so the ledger reflects the latest evidence,
   * then revoke (generation-CAS) and release the lease. In-flight and
   * quarantined jobs are NOT declared recovered here (#740): their
   * ledger entries persist under the channel root, and the next
   * launch's reconcile — or this session's requalify — must prove
   * terminal records, result envelopes, or generation loss before
   * re-entry. A claimed job already running inside AE is untouched;
   * interruption is the owned one-shot path's scope (#636), not this
   * attached transport's.
   */
  async close(): Promise<void> {
    await this.disconnect();
  }

  async disconnect(): Promise<void> {
    if (this.#closed) return;
    // Settle while still open (#740): #pumpOnce refuses after #closed.
    // A job that answered just before close gets a bounded window for
    // its terminal record to land and clear the ledger; anything still
    // unproven stays recorded for the next launch's reconcile.
    const settleDeadline = this.#now() + SETTLE_GRACE_MS;
    // The iteration cap also bounds an injected clock that never
    // advances: 40 polls ≈ 2s, past the grace window.
    for (let poll = 0; poll < 40; poll++) {
      this.#pumpOnce();
      const remaining = this.#settleLedgerOnce();
      if (remaining <= 0 || this.#now() >= settleDeadline) break;
      await this.#sleep(SETTLE_POLL_MS);
    }
    this.#closed = true;
    const prepared = this.#prepared;
    const root = prepared?.root ?? this.#channelRoot;
    this.#stopPump();
    this.#stopLeaseRenewal();
    this.#cancelOwnedStop();
    this.#prepared = null;
    this.#boundInstance = null;
    this.#inFlight = null;
    this.#awaitingTerminal = [];
    this.#quarantined = null;
    if (prepared !== null) {
      try {
        revokeReceiverChannel(prepared);
      } catch {
        // Revocation is best-effort here: a missing channel.json already
        // means the plug-in claims nothing, and the CAS inside
        // revokeReceiverChannel means a newer owner's channel is never
        // clobbered by this stale close.
      }
      releaseReceiverLease(prepared);
      // Wait for the heartbeat to go stale so a caller that proceeds
      // immediately does not race a plug-in that has not polled yet.
      const deadline = this.#now() + this.#revokeGraceMs;
      let lastTick = -1;
      let stablePolls = 0;
      while (this.#now() < deadline) {
        const beat = readReceiverHeartbeat(root ?? prepared.root);
        const tick =
          beat !== null && heartbeatMatches(beat, prepared) ? beat.lastTick : -1;
        if (tick === lastTick) {
          stablePolls++;
          if (stablePolls >= 3) break;
        } else {
          stablePolls = 0;
          lastTick = tick;
        }
        await this.#sleep(100);
      }
    }
    // The owned reclaim runs even when #prepared is already gone — the
    // retained-evidence path after a failed launch (#730 audit) is
    // exactly the case where the channel was torn down but the owned
    // process may still be alive.
    const owned = this.#ownedProcess;
    this.#watchdog = null;
    if (owned !== null) {
      // Reclaim the dedicated instance (#742): SIGTERM, bounded grace,
      // SIGKILL — or, with job evidence, an atomic TerminateJobObject.
      // A graceful `app.quit` already sent by the driver leaves this an
      // "already-gone" no-op; a quit that never landed or a wedged
      // instance is terminated here so close never leaks an After
      // Effects process. #766: the outcome is evidence, not an error
      // to swallow — "still-running" keeps #ownedProcess and is
      // reported by closureVerdict() as reclaim-failed, and the next
      // launch refuses until the census proves the pid gone.
      const failure = await this.#reclaimOwned(owned);
      if (failure === null) {
        this.#ownedProcess = null;
        this.#ownedReclaimFailed = null;
      } else {
        this.#ownedReclaimFailed = failure;
      }
    }
  }
}
