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
 * This transport never launches After Effects and never owns a
 * process: the host is always "attached". It is macOS-only for now —
 * `available()` is false elsewhere and `launch()` refuses with a
 * typed error rather than falling back to another transport.
 *
 * Delivery proof lives in the plug-in's per-request state record
 * (`outbox/<id>.state.json`): `claimed` means the script reached the
 * host, `done`/`refused`/`expired` are terminal. A job still pending
 * at the caller's deadline was never sent; a claimed job whose
 * result never arrives is UNKNOWN, exactly like the dispatcher lane.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
  heartbeatMatches,
  prepareReceiverChannel,
  publishReceiverJob,
  readReceiverArtifactManifest,
  readReceiverChannelMeta,
  readReceiverHeartbeat,
  readReceiverJobStatus,
  revokeReceiverChannel,
  type PreparedReceiverChannel,
  type ReceiverArtifactManifest,
  type ReceiverHeartbeat,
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
 * transport stops trusting the channel (#730). A claimed job that
 * never reaches a terminal record or a result file by then is
 * UNRECOVERED: the session quarantines rather than let the next
 * request overlap a script that may still be running inside AE.
 */
const IN_FLIGHT_DROP_GRACE_MS = 60_000;

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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
  /** Injected for tests. */
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly sleep?: Sleep;
  readonly heartbeatStaleMs?: number;
  readonly revokeGraceMs?: number;
  /** Test hook: shrink the unrecovered-job grace (#730). */
  readonly inFlightDropGraceMs?: number;
  /** Test hook: shrink the publish-side expiry grace. */
  readonly expiryGraceMs?: number;
};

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
  readonly #now: () => number;
  readonly #sleep: Sleep;
  readonly #heartbeatStaleMs: number;
  readonly #revokeGraceMs: number;
  readonly #inFlightDropGraceMs: number;
  readonly #expiryGraceMs: number;
  readonly #channelDir: string | undefined;
  readonly #expectedInstance: string | undefined;
  readonly #expectedAeVersionParts: readonly number[] | undefined;
  readonly #pluginArtifact: string | undefined;
  #artifact: ReceiverArtifactManifest | null = null;
  #attestedPlugin: { pluginVersion: string | null; buildSha256: string | null } | null = null;

  #prepared: PreparedReceiverChannel | null = null;
  #boundInstance: string | null = null;
  #closed = false;
  #inFlight: { readonly id: string; readonly dropAt: number; readonly resultPath: string } | null = null;
  /**
   * Set when an in-flight job outlived its recovery grace without a
   * terminal record or a result file (#730). While set, `invoke`
   * refuses: a script that may still be running inside AE must never
   * overlap the next request. Cleared only by proven recovery — the
   * job's late result/terminal record, or a new plug-in generation.
   */
  #quarantined: {
    readonly id: string;
    readonly reason: string;
    readonly instance: string;
    readonly resultPath: string;
  } | null = null;
  #pump: NodeJS.Timeout | null = null;

  constructor(options: InAeReceiverTransportOptions = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#heartbeatStaleMs = options.heartbeatStaleMs ?? HEARTBEAT_STALE_MS;
    this.#revokeGraceMs = options.revokeGraceMs ?? REVOKE_GRACE_MS;
    this.#inFlightDropGraceMs = options.inFlightDropGraceMs ?? IN_FLIGHT_DROP_GRACE_MS;
    this.#expiryGraceMs = options.expiryGraceMs ?? EXPIRY_GRACE_MS;
    this.#channelDir = options.channelDir;
    this.#expectedInstance = options.expectedInstance;
    this.#pluginArtifact = options.pluginArtifact;
    this.#expectedAeVersionParts =
      options.expectedAeVersion === undefined
        ? undefined
        : aeVersionParts(options.expectedAeVersion);
  }

  /* -------------------------------------------------------- channel */

  #requirePlatform(): void {
    if (this.#platform !== "darwin") {
      throw new HostUnavailableError(
        `the in-AE receiver plug-in is built for macOS only in this release ` +
          `(platform ${this.#platform}); there is no fallback transport`,
      );
    }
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
    return Promise.resolve(this.#platform === "darwin");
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
    this.#prepared = prepareReceiverChannel(this.#channelDir);
    this.#boundInstance = null;

    const deadline = this.#now() + 15_000;
    let beat: ReceiverHeartbeat | null = null;
    for (;;) {
      beat = this.#heartbeat();
      if (beat !== null) break;
      if (this.#now() >= deadline) {
        throw new HostUnavailableError(
          "no A8NReceiver heartbeat within 15s — is the A8NReceiver plug-in " +
            "installed in a running After Effects? (receiver/build.sh)",
        );
      }
      await this.#sleep(200);
    }

    this.#acceptHeartbeat(beat);
    this.#boundInstance = beat.instance;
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
    if (manifest.os !== "darwin" || manifest.arch !== process.arch) {
      throw new HostUnavailableError(
        `the receiver artifact targets ${manifest.os}/${manifest.arch}, ` +
          `not ${process.platform}/${process.arch}: refusing to operate it`,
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

  invoke(entryScriptPath: string, options: InvokeOptions = {}): Promise<void> {
    // Delivery is synchronous file work; surface every refusal as a
    // rejection so callers see one error channel.
    try {
      this.#publish(entryScriptPath, options);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return Promise.resolve();
  }

  #publish(entryScriptPath: string, options: InvokeOptions): void {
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
      script,
      scriptSha256,
      resultPath: paths.resultPath,
    };

    assertDispatchBudget(options);
    try {
      publishReceiverJob(prepared, paths.id, job);
    } catch (error) {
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
   * Clears #inFlight once the plug-in's state record reaches a
   * terminal verdict. The result envelope itself is written by the
   * entry script into the session outbox — the driver polls that
   * file; this pump only tracks delivery state for the in-flight
   * guard and for close().
   */
  #terminalStatus(id: string): boolean {
    const prepared = this.#prepared;
    if (prepared === null) return false;
    const status = readReceiverJobStatus(prepared, id);
    return status !== null && status.state !== "claimed";
  }

  #pumpOnce(): void {
    if (this.#closed || this.#prepared === null) {
      this.#stopPump();
      return;
    }
    // Late recovery of a quarantined job (#730): a result file or a
    // terminal state record proves the script did finish, so the
    // session may resume on the same generation.
    if (this.#quarantined !== null) {
      if (
        existsSync(this.#quarantined.resultPath) ||
        this.#terminalStatus(this.#quarantined.id)
      ) {
        this.#quarantined = null;
      }
      if (this.#quarantined === null && this.#inFlight === null) {
        this.#stopPump();
      }
      return;
    }
    if (this.#inFlight === null) {
      this.#stopPump();
      return;
    }
    // The result file existing means the entry script finished — the
    // driver has (or is about to) collect the answer, so the slot is
    // free even if the state record's terminal write is still in flight.
    if (existsSync(this.#inFlight.resultPath)) {
      this.#inFlight = null;
      this.#stopPump();
      return;
    }
    const status = readReceiverJobStatus(this.#prepared, this.#inFlight.id);
    if (status !== null && status.state !== "claimed") {
      this.#inFlight = null;
      this.#stopPump();
      return;
    }
    if (this.#now() >= this.#inFlight.dropAt) {
      // Unrecovered (#730): claimed — or never even recorded — past
      // expiry plus the recovery grace, with no verdict and no result.
      // The script may still be running inside AE; quarantine the
      // session instead of letting the next request overlap it.
      this.#quarantined = {
        id: this.#inFlight.id,
        reason:
          `job ${this.#inFlight.id} had no result and no terminal record ` +
          `${this.#inFlightDropGraceMs}ms past its expiry`,
        instance: this.#boundInstance ?? "",
        resultPath: this.#inFlight.resultPath,
      };
      this.#inFlight = null;
      // The pump stays armed: it watches for the late result that
      // proves recovery.
    }
  }

  /**
   * Exit quarantine (#730). Returns true only on proven recovery:
   *
   *  - the quarantined job's late result file or terminal state record
   *    arrived — the same generation finished late and the session can
   *    continue; or
   *  - the heartbeat now names a DIFFERENT receiver `instance`: the
   *    plug-in generation that owned the wedged job is gone (AE or the
   *    plug-in restarted), so the job is recovered by generation loss.
   *    The channel is re-prepared — new channel id + token — and the
   *    session rebinds to the new instance under the same pins and
   *    artifact attestation as launch().
   *
   * Otherwise the transport stays quarantined and this returns false:
   * re-entry is refused, and a fresh transport instance does not
   * inherit the quarantine only because it cannot see the old job —
   * callers must treat an unconfirmed recovery as terminal for this
   * candidate, exactly like the driver's UNKNOWN hold.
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

      const beat = this.#heartbeat();
      if (
        beat !== null &&
        quarantined.instance !== "" &&
        beat.instance !== quarantined.instance
      ) {
        // Generation loss is the recovery proof: rotate the channel so
        // nothing stamped with the old credentials can ever be claimed,
        // then rebind under the same pins/attestation as launch().
        try {
          revokeReceiverChannel(prepared);
        } catch {
          // A missing channel.json already means nothing more is claimed.
        }
        this.#prepared = prepareReceiverChannel(this.#channelDir);
        this.#boundInstance = null;
        this.#quarantined = null;
        this.#inFlight = null;
        try {
          const bindDeadline = Math.min(deadline, this.#now() + 15_000);
          let fresh: ReceiverHeartbeat | null = null;
          while (this.#now() < bindDeadline) {
            fresh = this.#heartbeat();
            if (fresh !== null) break;
            await this.#sleep(200);
          }
          if (fresh === null) {
            this.#quarantined = quarantined;
            return false;
          }
          this.#acceptHeartbeat(fresh);
          this.#boundInstance = fresh.instance;
          return true;
        } catch (error) {
          // Pin/attestation refusal: the wedge is resolved but this
          // session still may not operate the new generation.
          this.#quarantined = quarantined;
          throw error;
        }
      }

      if (this.#now() >= deadline) return false;
      await this.#sleep(200);
    }
  }

  /** The quarantine record, or null when the session is usable. */
  quarantine(): { readonly id: string; readonly reason: string } | null {
    return this.#quarantined === null
      ? null
      : { id: this.#quarantined.id, reason: this.#quarantined.reason };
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
    return null;
  }

  ownedProcess(): OwnedProcess | null {
    return null;
  }

  attestation(): Partial<HostAttestation> {
    return {
      pid: null,
      ownedProcess: null,
      platform: this.#platform === "darwin" ? { os: "darwin", arch: process.arch } : null,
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
   * Revoke the channel and wait — best effort — for the plug-in to
   * stop claiming. A job already claimed keeps running inside AE;
   * interruption is the stop/recovery ticket's scope (#730), not this
   * transport's.
   */
  async close(): Promise<void> {
    await this.disconnect();
  }

  async disconnect(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopPump();
    const prepared = this.#prepared;
    this.#prepared = null;
    this.#boundInstance = null;
    this.#inFlight = null;
    this.#quarantined = null;
    if (prepared === null) return;
    try {
      revokeReceiverChannel(prepared);
    } catch {
      // Revocation is best-effort here: a missing channel.json already
      // means the plug-in claims nothing.
    }
    // Wait for the heartbeat to go stale so a caller that proceeds
    // immediately does not race a plug-in that has not polled yet.
    const deadline = this.#now() + this.#revokeGraceMs;
    let lastTick = -1;
    let stablePolls = 0;
    while (this.#now() < deadline) {
      const beat = readReceiverHeartbeat(prepared.root);
      const tick = beat !== null && heartbeatMatches(beat, prepared) ? beat.lastTick : -1;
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
}
