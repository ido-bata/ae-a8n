/**
 * Cua Driver backend contract — #637 (`specs/` parent #337 program).
 *
 * This module fixes the vocabulary every Cua Driver integration uses:
 *
 *   - the capability honesty table (B01) — what the installed driver can
 *     and cannot do for an After Effects target, classified per
 *     capability as supported / unavailable / permission-required,
 *     never blurred into one "works" claim;
 *   - the typed result shape — `performed` / `refused` / `indeterminate`
 *     / `failed`, the same verdict family `src/input/types.ts` and
 *     `src/windowops/types.ts` use, plus the refusal codes the issue's
 *     B04 fault list names (stale target, ambiguous target, denial,
 *     backend loss, unknown outcome);
 *   - the target identity — a Cua action addresses `pid` + `window_id`
 *     with census attribution, exactly like `PanelTarget`: only
 *     `"owned"` may drive a mutation, and `"unproven"` is what an
 *     unavailable census degrades to.
 *
 * What this contract deliberately is NOT:
 *
 *   - a bypass of the safety gates. Capability here means "the driver
 *     exposes the mechanism", not "this run may use it". Authorization,
 *     qualification and the #636 debug-admission boundary still decide
 *     whether a route opens; this module only refuses honestly when the
 *     mechanism itself cannot serve.
 *   - a required runtime dependency. `CuaClient` is an injected port;
 *     the CLI subprocess client is one implementation. A consumer with
 *     no driver gets typed `unavailable`, never a silent fallback to
 *     another backend.
 *   - a claim of real-host verification. Every row ships at
 *     `implemented` / `automated test` until a qualified real-host lane
 *     (#636 D02–D04) produces evidence; `verified on real host` is
 *     reserved for that evidence and is never asserted here.
 */

/** The OS families cua-driver supports; ae-a8n's qualified lane is darwin-first. */
export type CuaPlatform = "darwin" | "win32" | "linux";

/**
 * Support honesty for one capability row — mirrors
 * `InputCapabilitySupport`: `implemented` means code exists and the
 * contract is tested, not that a real host proved it.
 */
export type CuaSupport =
  /** Mechanism exists in the driver and the adapter maps it. */
  | "supported"
  /** Exists but is deliberately not a default route (pixels, foreground). */
  | "restricted"
  /** The driver has no such mechanism. */
  | "unsupported"
  /** Exists but requires an explicit user authorization this contract cannot grant. */
  | "permission-required"
  /** Blocked on a human/environment fact. */
  | "needs-human";

/** Verification level — the repo taxonomy. Nothing here is real-host proven. */
export type CuaVerification =
  | "implemented"
  | "automated test"
  | "fake/mock only"
  | "verified on real host"
  | "unverified"
  | "unsupported";

/** The capability ids the B01 table fixes. */
export const CUA_CAPABILITY_IDS = [
  /** Enumerate top-level windows (incl. layer-8 modal panels) for a pid. */
  "window-enumeration",
  /** Accessibility-tree observation of one exact window. */
  "window-observation-ax",
  /** Screenshot / cropped-pixel observation of one exact window. */
  "window-observation-pixels",
  /** Semantic click / double / right / show-menu on an element token. */
  "semantic-pointer",
  /** Semantic text entry (AXValue / selected-text insertion). */
  "semantic-text",
  /** Semantic value set (AXValue, popup/select item choice). */
  "semantic-set-value",
  /** Key press, background delivery by default. */
  "semantic-keys",
  /** Hotkey chords — excluded from default routes by B01. */
  "semantic-hotkey",
  /** Wheel scroll over a re-verified target point or element. */
  "semantic-scroll",
  /** Press-drag-release between two verified points. */
  "semantic-drag",
  /** Application-menu path invocation through the AX menu APIs. */
  "menu-invoke",
  /** Exact top-level window frame set with independent readback. */
  "window-frame",
  /** Bounded predicate verification against one exact window. */
  "state-verify",
  /** Session lifecycle labels (start/end/get/list). */
  "session-lifecycle",
  /** CLI background app launch; not implemented by the adapter. */
  "launch-background",
  /** Foreground delivery — real HID transitions, window raising. */
  "foreground-delivery",
  /** Global desktop observation/input outside any one window. */
  "desktop-global",
  /** IME composition observation — owned by ae-a8n's own contract, not Cua. */
  "ime-composition",
] as const;

export type CuaCapabilityId = (typeof CUA_CAPABILITY_IDS)[number];

/** One row of the B01 capability table. */
export type CuaCapability = {
  readonly id: CuaCapabilityId;
  readonly support: CuaSupport;
  readonly verification: CuaVerification;
  /** CLI tools relevant to the row; support indicates what the adapter maps. */
  readonly tools: readonly string[];
  /** TCC permission the mechanism needs, when any. */
  readonly permission: "accessibility" | "screen-recording" | "automation" | "none";
  /** Why support is not full, or what gates it — present whenever not plainly supported. */
  readonly reason: string | null;
};

/** What a caller asks the backend to do. Observation never mutates. */
export type CuaAction =
  | {
      readonly kind: "click" | "double-click" | "right-click";
      readonly elementToken?: string;
      readonly x?: number;
      readonly y?: number;
      readonly action?: string;
    }
  | { readonly kind: "type-text"; readonly elementToken?: string; readonly text: string }
  | { readonly kind: "set-value"; readonly elementToken: string; readonly value: string }
  | {
      readonly kind: "press-key" | "hotkey";
      readonly key?: string;
      readonly keys?: readonly string[];
      readonly elementToken?: string;
    }
  | {
      readonly kind: "scroll";
      readonly elementToken?: string;
      readonly x?: number;
      readonly y?: number;
      readonly direction?: string;
      readonly amount?: number;
    }
  | {
      readonly kind: "drag";
      readonly from: { readonly x: number; readonly y: number };
      readonly to: { readonly x: number; readonly y: number };
    }
  | { readonly kind: "invoke-menu"; readonly path: readonly string[] }
  | {
      readonly kind: "set-window-frame";
      readonly x?: number;
      readonly y?: number;
      readonly width?: number;
      readonly height?: number;
    };

export type CuaActionKind = CuaAction["kind"];

/**
 * Final verdict of one backend call — the same family
 * `InputVerdict`/`WindowOpResult` report. `indeterminate` means the
 * driver may or may not have delivered; the backend never resends.
 */
export type CuaVerdict = "performed" | "refused" | "indeterminate" | "failed";

/**
 * Typed refusal/failure codes. The B04 fault list maps here:
 * `stale-target` (element token or window identity no longer current),
 * `ambiguous-target` (locator matched more than one window),
 * `denied` (driver/TCC/automation consent refused),
 * `backend-lost` (daemon unreachable, timed out, or returned
 * unparseable output), `unknown-outcome` (`effect:"unverifiable"` —
 * delivery unproven, reported as indeterminate, never retried).
 */
export type CuaErrorCode =
  | "unavailable"
  | "unsupported"
  | "refused"
  | "indeterminate"
  | "failed"
  | "stale-target"
  | "ambiguous-target"
  | "denied"
  | "backend-lost"
  | "unknown-outcome"
  | "unproven"
  | "needs-human";

/**
 * Who a resolved window belongs to — the same attribution vocabulary
 * `PanelAttribution` uses. Only `"owned"` may drive a mutation; an
 * unavailable census degrades to `"unproven"` and refuses.
 */
export type CuaAttribution = "owned" | "foreign" | "unmatched" | "unproven";

/** The exact window a call addresses: pid + driver window_id + attribution. */
export type CuaTarget = {
  readonly pid: number;
  readonly windowId: number;
  readonly attribution: CuaAttribution;
};

/**
 * The typed result every backend call returns. `value` is present only
 * on `performed`; `refusal` names the code and a traceable detail on
 * every non-performed verdict. `raw` keeps the driver's structured
 * payload as evidence — never interpreted as success by itself.
 */
export type CuaResult<T> = {
  readonly verdict: CuaVerdict;
  readonly value?: T;
  readonly refusal?: {
    readonly code: CuaErrorCode;
    readonly detail: string;
  };
  readonly raw?: unknown;
};

/**
 * One audit record per driver call — the same role `InputAuditRecord`
 * plays for `src/input`: who was addressed, what was asked, what the
 * verdict was. Emitted through the optional `onAudit` sink; the backend
 * never blocks on it and a throwing sink cannot change a verdict.
 */
export type CuaAuditRecord = {
  readonly tool: string;
  readonly target: { readonly pid: number; readonly windowId: number } | null;
  readonly verdict: CuaVerdict;
  readonly code: CuaErrorCode | null;
  readonly detail: string | null;
};

/** Performed helper — the only way a `performed` verdict is constructed. */
export function cuaPerformed<T>(value: T, raw?: unknown): CuaResult<T> {
  return { verdict: "performed", value, ...(raw === undefined ? {} : { raw }) };
}

/** Refused helper — every non-performed verdict routes through here. */
export function cuaRefused<T>(
  verdict: Exclude<CuaVerdict, "performed">,
  code: CuaErrorCode,
  detail: string,
  raw?: unknown,
): CuaResult<T> {
  return {
    verdict,
    refusal: { code, detail },
    ...(raw === undefined ? {} : { raw }),
  };
}
