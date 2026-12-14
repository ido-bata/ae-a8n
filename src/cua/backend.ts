/**
 * The Cua Driver GUI backend (#637, B02/B04).
 *
 * One typed surface over the injected `CuaClient` for the operations an
 * After Effects automation may legitimately need: window enumeration
 * and observation, semantic actions on element tokens, bounded
 * verification, and session lifecycle. It is a *provider*, not a
 * policy: it refuses honestly when the mechanism cannot serve and it
 * never decides that a route is qualified — that stays with the #636
 * admission boundary and the per-class safety gates.
 *
 * Contract enforced here, on every call:
 *
 *   1. **Explicit selection only.** Constructing this backend is the
 *      opt-in; there is no auto-detection that silently reroutes an
 *      existing caller. `discover()` reports availability; it does not
 *      enable anything.
 *   2. **Owned attribution for mutation.** Every action and frame set
 *      requires `target.attribution === "owned"`. `foreign`,
 *      `unmatched` and `unproven` refuse before the driver is called —
 *      the same rule `PanelTarget` mutations follow.
 *   3. **Capability honesty.** Each action kind maps to a B01
 *      capability row. `unsupported` refuses `unsupported`;
 *      `permission-required` refuses `denied` (this contract cannot
 *      grant TCC/Automation/foreground authorization); `restricted`
 *      (pixel drag today) refuses unless the caller passes
 *      `allowRestricted: true` — the explicit per-call opt-in the
 *      issue requires for non-default routes.
 *   4. **Fresh targets only.** Element tokens are `<snapshot_id>:N`.
 *      The backend records the snapshot id of every observation it
 *      performs and refuses `stale-target` when an action's token
 *      prefix does not match the latest observation *through this
 *      backend* for that (pid, window_id). Acting on a token the
 *      backend never issued is refused the same way — there is no way
 *      to prove freshness otherwise.
 *   5. **Ambiguity refuses.** `resolveWindow` returns `ambiguous-target`
 *      when a locator matches more than one window; callers must
 *      narrow the locator, never take the first row.
 *   6. **No silent fallback, no blind resend.** Driver refusals map to
 *      typed verdicts; `effect:"unverifiable"` maps to
 *      `indeterminate`/`unknown-outcome`; transport failures map to
 *      `failed`/`backend-lost`. Nothing is retried inside the backend.
 *   7. **Session hygiene.** `endSession` is the only lifecycle call
 *      that mutates driver state; `cua-driver stop` is never issued —
 *      the daemon is shared infrastructure, not ours to kill.
 */

import {
  CUA_CAPABILITIES,
  CUA_DRIVER_EVALUATED_VERSION,
  cuaCapability,
  cuaDefaultRouteCapabilities,
  cuaPlatformFor,
} from "./capabilities.js";
import {
  probeCuaDriver,
  type CuaCliClientOptions,
  type CuaClient,
  type CuaDiscovery,
  type CuaRawResult,
} from "./client.js";
import {
  cuaPerformed,
  cuaRefused,
  type CuaAction,
  type CuaActionKind,
  type CuaAuditRecord,
  type CuaCapability,
  type CuaErrorCode,
  type CuaPlatform,
  type CuaResult,
  type CuaTarget,
} from "./types.js";

/** Options for {@link CuaGuiBackend}. */
export type CuaBackendOptions = {
  readonly client: CuaClient;
  /**
   * Public session label forwarded to lifecycle tools only
   * (`start_session`/`end_session`/`get_session`/`list_sessions`).
   * Observation/action tools run on the transport's implicit session —
   * element tokens are snapshot-scoped, not session-scoped, so this is
   * sufficient for the observe→act→verify loop this backend exposes.
   */
  readonly session?: string;
  /** Host platform; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Per-call driver timeout; default 30s, observe calls may raise it. */
  readonly callTimeoutMs?: number;
  /**
   * Optional audit sink — one `CuaAuditRecord` per driver call, same
   * role `InputAuditRecord` plays for `src/input`. Never allowed to
   * change a verdict; a throwing sink is swallowed.
   */
  readonly onAudit?: (record: CuaAuditRecord) => void;
};

/** A window row as `list_windows` reports it (fields we consume). */
export type CuaWindowInfo = {
  readonly windowId: number;
  readonly pid: number;
  readonly appName: string | null;
  readonly title: string | null;
  readonly layer: number | null;
  readonly onScreen: boolean | null;
  readonly kind: string | null;
  readonly raw: unknown;
};

/** What `windowState` returns: the driver's payload plus the snapshot id we verified. */
export type CuaWindowState = {
  /** `<snapshot_id>` portion of element tokens issued by this read. */
  readonly snapshotId: string | null;
  /** Whether the response carried an AX tree (vs pixels/degraded). */
  readonly hasTree: boolean;
  readonly degradedReason: string | null;
  readonly raw: unknown;
};

/** What an action call returns. `effect` is the driver's own honesty field, preserved. */
export type CuaActionOutcome = {
  readonly effect: string | null;
  readonly committed: string | null;
  readonly raw: unknown;
};

/** Locator for {@link CuaGuiBackend.resolveWindow}; every field narrows, none identifies alone. */
export type CuaWindowLocator = {
  readonly pid?: number;
  readonly app?: string;
  readonly title?: string;
  readonly onScreenOnly?: boolean;
};

/** Per-call options shared by observe/act/verify. */
export type CuaCallOptions = {
  /** Explicit opt-in for `restricted` capabilities (pixel drag today). */
  readonly allowRestricted?: boolean;
  readonly timeoutMs?: number;
};

const ACTION_TOOL: Readonly<Record<CuaActionKind, string>> = {
  click: "click",
  "double-click": "double_click",
  "right-click": "right_click",
  "type-text": "type_text",
  "set-value": "set_value",
  "press-key": "press_key",
  hotkey: "hotkey",
  scroll: "scroll",
  drag: "drag",
  "invoke-menu": "invoke_menu",
  "set-window-frame": "set_window_frame",
};

/** Which B01 row gates each action kind. */
const ACTION_CAPABILITY: Readonly<Record<CuaActionKind, CuaCapability["id"]>> = {
  click: "semantic-pointer",
  "double-click": "semantic-pointer",
  "right-click": "semantic-pointer",
  "type-text": "semantic-text",
  "set-value": "semantic-set-value",
  "press-key": "semantic-keys",
  hotkey: "semantic-hotkey",
  scroll: "semantic-scroll",
  drag: "semantic-drag",
  "invoke-menu": "menu-invoke",
  "set-window-frame": "window-frame",
};

/** Driver refusal codes that mean "consent/permission missing", mapped to `denied`. */
const DENIED_CODES = new Set([
  "automation_consent_required",
  "permission_denied",
  "screen_recording_denied",
  "accessibility_denied",
  "background_unavailable",
]);

/** Tools that accept the public `session` label. */
const SESSION_TOOLS = new Set([
  "start_session",
  "end_session",
  "get_session",
  "list_sessions",
]);

export class CuaGuiBackend {
  readonly #client: CuaClient;
  readonly #session: string | undefined;
  readonly #platform: CuaPlatform;
  readonly #callTimeoutMs: number;
  readonly #onAudit: ((record: CuaAuditRecord) => void) | undefined;
  /** Latest snapshot id per `${pid}:${windowId}` — the freshness record for element tokens. */
  readonly #snapshots = new Map<string, string>();

  constructor(options: CuaBackendOptions) {
    this.#client = options.client;
    this.#session = options.session;
    this.#platform = cuaPlatformFor(options.platform ?? process.platform);
    this.#callTimeoutMs = options.callTimeoutMs ?? 30_000;
    this.#onAudit = options.onAudit;
  }

  get platform(): CuaPlatform {
    return this.#platform;
  }

  /**
   * Discovery: driver availability plus the honest capability table.
   * Reports what the host can verify; enables nothing.
   */
  async discover(): Promise<{
    readonly discovery: CuaDiscovery;
    readonly capabilities: readonly CuaCapability[];
    readonly evaluatedVersion: string;
    /**
     * Whether the discovered driver version equals the version this
     * contract was evaluated against. `null` when the version string
     * could not be parsed — mismatch is data for the caller, never a
     * silent upgrade or downgrade of capability claims.
     */
    readonly versionMatchesEvaluated: boolean | null;
  }> {
    // probeCuaDriver shells out itself; when the caller injected a
    // non-CLI client we still probe via CLI because discovery is about
    // the *host's* driver, not the transport. A custom client can pass
    // its own probe through `discoverWith`.
    const discovery = await probeCuaDriver();
    return {
      discovery,
      capabilities: CUA_CAPABILITIES,
      evaluatedVersion: CUA_DRIVER_EVALUATED_VERSION,
      versionMatchesEvaluated: cuaVersionMatches(discovery.version),
    };
  }

  /** The static default-route set, for callers building capability reports. */
  defaultRouteCapabilities(): readonly CuaCapability[] {
    return cuaDefaultRouteCapabilities();
  }

  /** Enumerate top-level windows; `pid` narrows to one app's windows on every layer (modals included). */
  async listWindows(
    filter: { readonly pid?: number; readonly app?: string; readonly onScreenOnly?: boolean } = {},
    opts?: CuaCallOptions,
  ): Promise<CuaResult<readonly CuaWindowInfo[]>> {
    const args: Record<string, unknown> = {};
    if (filter.pid !== undefined) args.pid = filter.pid;
    if (filter.app !== undefined) args.app = filter.app;
    if (filter.onScreenOnly === true) args.on_screen_only = true;
    const result = await this.#call("list_windows", args, opts, null);
    if (result.verdict !== "performed") {
      return asFailure(result);
    }
    const windows = extractArray(result.value, ["windows", "result", "items"]);
    const mapped = windows
      .map((row) => toWindowInfo(row))
      .filter((row): row is CuaWindowInfo => row !== null);
    return cuaPerformed(mapped, result.raw);
  }

  /**
   * Resolve a locator to exactly one owned-capable window. Zero matches
   * → `refused`/`unavailable`; more than one → `refused`/`ambiguous-target`.
   * The returned target carries `"unproven"` attribution — the caller
   * (census owner) upgrades it to `"owned"` before any mutation; this
   * backend never asserts ownership itself.
   */
  async resolveWindow(
    locator: CuaWindowLocator,
    opts?: CuaCallOptions,
  ): Promise<CuaResult<CuaTarget>> {
    const listed = await this.listWindows(
      {
        ...(locator.pid === undefined ? {} : { pid: locator.pid }),
        ...(locator.app === undefined ? {} : { app: locator.app }),
        ...(locator.onScreenOnly === undefined ? {} : { onScreenOnly: locator.onScreenOnly }),
      },
      opts,
    );
    if (listed.verdict !== "performed") {
      return asFailure(listed);
    }
    const rows = listed.value ?? [];
    if (rows.length === 0) {
      return cuaRefused(
        "refused",
        "unavailable",
        "window enumeration returned no rows",
        listed.raw,
      );
    }
    const titleNeedle = locator.title?.toLowerCase();
    const matches = rows.filter(
      (row) =>
        (locator.pid === undefined || row.pid === locator.pid) &&
        (titleNeedle === undefined ||
          (row.title ?? "").toLowerCase().includes(titleNeedle)),
    );
    if (matches.length === 0) {
      return cuaRefused(
        "refused",
        "unavailable",
        `no window matches locator ${JSON.stringify(locator)}`,
        listed.raw,
      );
    }
    if (matches.length > 1) {
      return cuaRefused(
        "refused",
        "ambiguous-target",
        `locator ${JSON.stringify(locator)} matched ${matches.length} windows; ` +
          "narrow pid/title/window_id — the backend never picks the first row",
        listed.raw,
      );
    }
    const only = matches[0] as CuaWindowInfo;
    return cuaPerformed(
      { pid: only.pid, windowId: only.windowId, attribution: "unproven" },
      listed.raw,
    );
  }

  /**
   * Snapshot one exact window: AX tree + screenshot + a fresh
   * `snapshotId` the backend records for token freshness. A degraded
   * read (`ax_window_unresolved`, `app_unresponsive`, `screen_locked`,
   * …) still performs — the degradation is evidence in the payload,
   * and acting on an empty tree is the caller's typed refusal to make.
   */
  async windowState(
    target: CuaTarget,
    query?: { readonly query?: string; readonly maxElements?: number; readonly maxDepth?: number; readonly includeScreenshot?: boolean },
    opts?: CuaCallOptions,
  ): Promise<CuaResult<CuaWindowState>> {
    const denied = this.#requireOwned<CuaWindowState>(target, "observe");
    if (denied !== null) {
      return denied;
    }
    const args: Record<string, unknown> = { pid: target.pid, window_id: target.windowId };
    if (query?.query !== undefined) args.query = query.query;
    if (query?.maxElements !== undefined) args.max_elements = query.maxElements;
    if (query?.maxDepth !== undefined) args.max_depth = query.maxDepth;
    if (query?.includeScreenshot === false) args.include_screenshot = false;
    const result = await this.#call("get_window_state", args, opts, target);
    if (result.verdict !== "performed") {
      return asFailure(result);
    }
    const snapshotId = extractSnapshotId(result.value);
    const key = windowKey(target);
    if (snapshotId !== null) {
      this.#snapshots.set(key, snapshotId);
    }
    const state: CuaWindowState = {
      snapshotId,
      hasTree: hasTreePayload(result.value),
      degradedReason: extractDegradedReason(result.value),
      raw: result.value,
    };
    return cuaPerformed(state, result.raw);
  }

  /**
   * Perform one semantic action on an exact owned window. Element-token
   * actions must carry a token issued by this backend's latest
   * observation of that window; pixel actions (`x`/`y`) are allowed but
   * reported with their restricted-route provenance in `raw`.
   */
  async act(
    target: CuaTarget,
    action: CuaAction,
    opts?: CuaCallOptions,
  ): Promise<CuaResult<CuaActionOutcome>> {
    const denied = this.#requireOwned<CuaActionOutcome>(target, "act");
    if (denied !== null) {
      return denied;
    }
    const gated = this.#gateAction(action, opts);
    if (gated !== null) {
      return gated;
    }
    const stale = this.#checkTokenFreshness(target, action);
    if (stale !== null) {
      return stale;
    }
    const tool = ACTION_TOOL[action.kind];
    const args = this.#actionArgs(target, action);
    const result = await this.#call(tool, args, opts, target);
    if (result.verdict !== "performed") {
      return asFailure(result);
    }
    const outcome = extractActionOutcome(result.value);
    // effect:"unverifiable" is the driver's honesty signal — delivery
    // unproven. Report indeterminate; never resend, never claim success.
    if (outcome.effect === "unverifiable") {
      return cuaRefused(
        "indeterminate",
        "unknown-outcome",
        `driver reports effect "unverifiable" for ${action.kind}: delivery unproven`,
        result.raw,
      );
    }
    if (outcome.effect === "refused" || hasRefusalPayload(result.value)) {
      return cuaRefused(
        "refused",
        refusalCode(result.value),
        `driver refused ${action.kind}: ${refusalDetail(result.value)}`,
        result.raw,
      );
    }
    return cuaPerformed(outcome, result.raw);
  }

  /** Bounded predicate verification against one exact window (`verify_state`). */
  async verify(
    target: CuaTarget,
    expect: readonly Record<string, unknown>[],
    opts?: CuaCallOptions,
  ): Promise<CuaResult<unknown>> {
    const denied = this.#requireOwned(target, "verify");
    if (denied !== null) {
      return denied;
    }
    if (expect.length === 0 || expect.length > 8) {
      return cuaRefused(
        "refused",
        "unsupported",
        "verify_state takes 1–8 predicates; got " + String(expect.length),
      );
    }
    return this.#call(
      "verify_state",
      { pid: target.pid, window_id: target.windowId, expect: [...expect] },
      opts,
      target,
    );
  }

  /**
   * End this backend's session label on the driver. Idempotent by
   * contract; the only lifecycle mutation the backend performs.
   * `cua-driver stop` is never issued — the daemon is shared.
   */
  async endSession(opts?: CuaCallOptions): Promise<CuaResult<null>> {
    const result = await this.#call(
      "end_session",
      this.#session === undefined ? {} : { session: this.#session },
      opts,
      null,
    );
    if (result.verdict !== "performed") {
      return asFailure(result);
    }
    return cuaPerformed(null, result.raw);
  }

  // ---- internals -------------------------------------------------------

  #requireOwned<T>(target: CuaTarget, verb: string): CuaResult<T> | null {
    if (target.attribution !== "owned") {
      return cuaRefused<T>(
        "refused",
        "unproven",
        `cannot ${verb} on attribution "${target.attribution}": only "owned" ` +
          "targets may drive a Cua mutation — attribution comes from the census, " +
          "never from this backend",
      );
    }
    return null;
  }

  #gateAction(action: CuaAction, opts?: CuaCallOptions): CuaResult<CuaActionOutcome> | null {
    const capability = cuaCapability(ACTION_CAPABILITY[action.kind]);
    if (capability === undefined) {
      return cuaRefused(
        "refused",
        "unsupported",
        `no B01 capability row gates ${action.kind}`,
      );
    }
    if (capability.support === "unsupported") {
      return cuaRefused(
        "refused",
        "unsupported",
        `${action.kind} is unsupported: ${capability.reason ?? "no driver mechanism"}`,
      );
    }
    if (capability.support === "permission-required") {
      return cuaRefused(
        "refused",
        "denied",
        `${action.kind} requires authorization this contract cannot grant ` +
          `(${capability.permission}): ${capability.reason ?? "permission-required route"}`,
      );
    }
    if (capability.support === "restricted" && opts?.allowRestricted !== true) {
      return cuaRefused(
        "refused",
        "unsupported",
        `${action.kind} is a restricted route (${capability.id}): it is not a ` +
          "default path — pass allowRestricted to opt in explicitly",
      );
    }
    return null;
  }

  #checkTokenFreshness(
    target: CuaTarget,
    action: CuaAction,
  ): CuaResult<CuaActionOutcome> | null {
    const token = actionToken(action);
    if (token === undefined) {
      return null;
    }
    const recorded = this.#snapshots.get(windowKey(target));
    if (recorded === undefined) {
      return cuaRefused(
        "refused",
        "stale-target",
        `element token ${token} cannot be freshness-checked: this backend ` +
          "has no observation of that window — call windowState first",
      );
    }
    const prefix = token.split(":", 1)[0];
    if (prefix !== recorded) {
      return cuaRefused(
        "refused",
        "stale-target",
        `element token ${token} was issued by snapshot ${prefix}, but this ` +
          `backend's latest observation of the window is ${recorded} — ` +
          "re-observe before acting",
      );
    }
    return null;
  }

  #actionArgs(target: CuaTarget, action: CuaAction): Record<string, unknown> {
    const args: Record<string, unknown> = { pid: target.pid };
    const token = actionToken(action);
    switch (action.kind) {
      case "click":
      case "double-click":
      case "right-click":
        if (token !== undefined) {
          args.element_token = token;
        } else {
          args.x = action.x;
          args.y = action.y;
        }
        if (action.action !== undefined) args.action = action.action;
        break;
      case "type-text":
        if (token !== undefined) args.element_token = token;
        args.text = action.text;
        break;
      case "set-value":
        args.element_token = action.elementToken;
        args.value = action.value;
        break;
      case "press-key":
        if (token !== undefined) args.element_token = token;
        args.key = action.key;
        break;
      case "hotkey":
        if (token !== undefined) args.element_token = token;
        args.keys = [...(action.keys ?? [])];
        break;
      case "scroll":
        if (token !== undefined) {
          args.element_token = token;
        } else {
          args.x = action.x;
          args.y = action.y;
        }
        if (action.direction !== undefined) args.direction = action.direction;
        if (action.amount !== undefined) args.amount = action.amount;
        break;
      case "drag":
        args.from_x = action.from.x;
        args.from_y = action.from.y;
        args.to_x = action.to.x;
        args.to_y = action.to.y;
        break;
      case "invoke-menu":
        args.path = [...action.path];
        break;
      case "set-window-frame":
        args.window_id = target.windowId;
        if (action.x !== undefined) args.x = action.x;
        if (action.y !== undefined) args.y = action.y;
        if (action.width !== undefined) args.width = action.width;
        if (action.height !== undefined) args.height = action.height;
        break;
    }
    return args;
  }

  async #call(
    tool: string,
    args: Record<string, unknown>,
    opts: CuaCallOptions | undefined,
    target: CuaTarget | null,
  ): Promise<CuaResult<unknown>> {
    const merged: Record<string, unknown> = { ...args };
    if (SESSION_TOOLS.has(tool) && this.#session !== undefined) {
      merged.session = this.#session;
    }
    const raw = await this.#client.call(tool, merged, {
      timeoutMs: opts?.timeoutMs ?? this.#callTimeoutMs,
    });
    const result = mapRawResult(raw, tool);
    this.#emitAudit(tool, target, result);
    return result;
  }

  #emitAudit(tool: string, target: CuaTarget | null, result: CuaResult<unknown>): void {
    if (this.#onAudit === undefined) {
      return;
    }
    try {
      this.#onAudit({
        tool,
        target: target === null ? null : { pid: target.pid, windowId: target.windowId },
        verdict: result.verdict,
        code: result.refusal?.code ?? null,
        detail: result.refusal?.detail ?? null,
      });
    } catch {
      // An audit sink must never change a verdict.
    }
  }
}

/**
 * Propagate a non-performed verdict to a differently-typed result
 * slot. `exactOptionalPropertyTypes` keeps `value` out of failure
 * results, so the refusal is rebuilt rather than cast.
 */
function asFailure<T>(result: CuaResult<unknown>): CuaResult<T> {
  if (result.verdict === "performed" || result.refusal === undefined) {
    throw new Error("asFailure requires a non-performed result");
  }
  return {
    verdict: result.verdict,
    refusal: result.refusal,
    ...(result.raw === undefined ? {} : { raw: result.raw }),
  };
}

/**
 * Compare a `cua-driver --version` string against the evaluated
 * version. Exact semver equality only — a different driver version is
 * a different capability surface, and the table makes no compatibility
 * claims beyond what was measured.
 */
export function cuaVersionMatches(version: string | null): boolean | null {
  if (version === null) {
    return null;
  }
  const match = /(\d+\.\d+\.\d+)/.exec(version);
  if (match === null) {
    return null;
  }
  return match[1] === CUA_DRIVER_EVALUATED_VERSION;
}

function windowKey(target: CuaTarget): string {
  return `${target.pid}:${target.windowId}`;
}

function actionToken(action: CuaAction): string | undefined {
  if ("elementToken" in action && typeof action.elementToken === "string") {
    return action.elementToken;
  }
  return undefined;
}

function toWindowInfo(row: unknown): CuaWindowInfo | null {
  if (typeof row !== "object" || row === null) {
    return null;
  }
  const record = row as Record<string, unknown>;
  const windowId = record.window_id;
  const pid = record.pid;
  if (typeof windowId !== "number" || typeof pid !== "number") {
    return null;
  }
  return {
    windowId,
    pid,
    appName: typeof record.app_name === "string" ? record.app_name : null,
    title: typeof record.title === "string" ? record.title : null,
    layer: typeof record.layer === "number" ? record.layer : null,
    onScreen: typeof record.is_on_screen === "boolean" ? record.is_on_screen : null,
    kind: typeof record.kind === "string" ? record.kind : null,
    raw: row,
  };
}

/** Unwrap the driver's structured payload from the CLI/MCP envelope. */
function digStructured(value: unknown): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if ("structuredContent" in record && record.structuredContent !== undefined) {
    return record.structuredContent;
  }
  if ("result" in record && typeof record.result === "object" && record.result !== null) {
    return record.result;
  }
  return value;
}

function extractArray(value: unknown, keys: readonly string[]): readonly unknown[] {
  const dug = digStructured(value);
  if (Array.isArray(dug)) {
    return dug;
  }
  if (typeof dug === "object" && dug !== null) {
    const record = dug as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(record[key])) {
        return record[key] as readonly unknown[];
      }
    }
  }
  return [];
}

function extractSnapshotId(value: unknown): string | null {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return null;
  }
  const record = dug as Record<string, unknown>;
  for (const key of ["snapshot_id", "snapshotId"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}

function hasTreePayload(value: unknown): boolean {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return false;
  }
  const record = dug as Record<string, unknown>;
  return (
    typeof record.tree_markdown === "string" ||
    Array.isArray(record.elements) ||
    record.has_accessibility_tree === true
  );
}

function extractDegradedReason(value: unknown): string | null {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return null;
  }
  const record = dug as Record<string, unknown>;
  return typeof record.degraded_reason === "string" ? record.degraded_reason : null;
}

function extractActionOutcome(value: unknown): CuaActionOutcome {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return { effect: null, committed: null, raw: value };
  }
  const record = dug as Record<string, unknown>;
  return {
    effect: typeof record.effect === "string" ? record.effect : null,
    committed: typeof record.committed === "string" ? record.committed : null,
    raw: value,
  };
}

function hasRefusalPayload(value: unknown): boolean {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return false;
  }
  const record = dug as Record<string, unknown>;
  return (
    record.ok === false ||
    record.success === false ||
    (typeof record.error === "object" && record.error !== null)
  );
}

function refusalCode(value: unknown): CuaErrorCode {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return "refused";
  }
  const record = dug as Record<string, unknown>;
  const error = record.error;
  const code =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>).code
      : record.code;
  if (typeof code === "string" && DENIED_CODES.has(code)) {
    return "denied";
  }
  if (typeof code === "string" && code.includes("stale")) {
    return "stale-target";
  }
  return "refused";
}

function refusalDetail(value: unknown): string {
  const dug = digStructured(value);
  if (typeof dug !== "object" || dug === null) {
    return "driver refusal";
  }
  const record = dug as Record<string, unknown>;
  const error = record.error;
  if (typeof error === "object" && error !== null) {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string") {
      return message;
    }
  }
  if (typeof record.message === "string") {
    return record.message;
  }
  return "driver refusal";
}

/**
 * Map a raw transport result to the typed verdict. Transport failures
 * (spawn error, timeout, unparseable stdout) are `failed`/
 * `backend-lost`; a driver-side structured refusal inside an `ok`
 * result is handled by the caller that knows the operation's honesty
 * fields (`effect`, `error`).
 */
export function mapRawResult(raw: CuaRawResult, tool: string): CuaResult<unknown> {
  if (raw.ok) {
    return cuaPerformed(raw.structured, raw.structured);
  }
  const { code, message } = raw.error;
  if (code === "ENOENT" || code === "EACCES") {
    return cuaRefused(
      "failed",
      "unavailable",
      `cua-driver binary not usable for ${tool}: ${message}`,
    );
  }
  return cuaRefused(
    "failed",
    "backend-lost",
    `${tool} transport failure: ${message}`,
  );
}

export { CUA_DRIVER_EVALUATED_VERSION };
export type { CuaCliClientOptions, CuaClient, CuaDiscovery };
