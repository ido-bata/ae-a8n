/**
 * The B01 capability table (#637) — what the installed cua-driver can
 * and cannot do for an After Effects target, classified per
 * capability. Facts come from the version-matched installed skill
 * (cua-driver 0.73.7) and its advertised tool schemas (`list-tools`,
 * `describe`), cross-checked against `cua-driver status` and
 * `permissions status` on the evaluating host.
 *
 * Classification rules the table follows:
 *
 *   - `supported` — the mechanism exists and the adapter maps it; the
 *     row still ships at `implemented`/`automated test` verification
 *     because no qualified real-host lane has run it yet.
 *   - `restricted` — the mechanism exists but is deliberately NOT a
 *     default route: pixel-coordinate input, foreground delivery and
 *     semantic-to-pixel fallback all require an explicit per-call
 *     opt-in, per the issue's "既定経路に含めない" rule.
 *   - `permission-required` — reachable only after an authorization
 *     this contract cannot grant (TCC prompts, per-app Automation
 *     consent, or the #636 interaction authorization). The driver
 *     reports these as typed refusals (`automation_consent_required`,
 *     `background_unavailable`), never silent escalation.
 *   - `unsupported` / `needs-human` — no mechanism, or blocked on a
 *     fact only a human/environment can supply.
 *
 * Per-capability notes that keep the table honest:
 *
 *   - Window identity is `pid` + `window_id` from `list_windows`, which
 *     enumerates WindowServer top-level windows including off-Space and
 *     minimized ones, and — with `pid` — every layer, so layer-8 modal
 *     panels (alerts, open/save panels, app-modal dialogs) are
 *     observable. AppKit helper windows and the driver's own overlay
 *     are omitted by the driver itself.
 *   - `window_owner_pid_mismatch` is a real case: sandboxed Open/Save
 *     panels belong to a panel service, not the app pid — the adapter
 *     must treat that refusal as target-identity evidence, not retry.
 *   - Element tokens are `<snapshot_id>:N`, scoped to (pid, window_id)
 *     and staled by the next snapshot of the same window; the backend
 *     enforces freshness against its own observation record rather
 *     than trusting a caller-supplied token.
 *   - `effect:"unverifiable"` is the driver's own honesty signal
 *     (e.g. `type_text` on web content, `hotkey` chords): the backend
 *     reports it as `indeterminate`/`unknown-outcome` and never
 *     resends.
 *   - `delivery_mode:"foreground"` exists on click/type/press/hotkey
 *     and raises the window with real HID transitions — classified
 *     `permission-required`, off every default path.
 *   - Session lifecycle is per-label (`start_session`/`end_session`);
 *     `cua-driver stop` on the shared daemon is NOT the session end
 *     and is never issued by the backend.
 */

import type { CuaCapability, CuaCapabilityId, CuaPlatform } from "./types.js";

/** The evaluated driver version this table was written against. */
export const CUA_DRIVER_EVALUATED_VERSION = "0.73.7";

/**
 * The static B01 table. `support`/`verification` here describe the
 * mechanism and the adapter contract; live availability (binary,
 * daemon, TCC) is overlaid by `cuaAvailability()` at discovery time —
 * a supported row on a host without the driver still reports
 * `unavailable`, never silently downgraded to another backend.
 */
export const CUA_CAPABILITIES: readonly CuaCapability[] = [
  {
    id: "window-enumeration",
    support: "supported",
    verification: "automated test",
    tools: ["list_windows", "list_apps"],
    permission: "accessibility",
    reason: null,
  },
  {
    id: "window-observation-ax",
    support: "supported",
    verification: "automated test",
    tools: ["get_window_state"],
    permission: "accessibility",
    reason:
      "AX tree can lie on some surfaces (Electron, Catalyst, virtualized rows); " +
      "cross-check the screenshot before treating absence as fact.",
  },
  {
    id: "window-observation-pixels",
    support: "supported",
    verification: "automated test",
    tools: ["get_window_state", "zoom", "get_desktop_state"],
    permission: "screen-recording",
    reason: null,
  },
  {
    id: "semantic-pointer",
    support: "supported",
    verification: "automated test",
    tools: ["click", "double_click", "right_click"],
    permission: "accessibility",
    reason:
      "element_token path works on backgrounded/minimized/off-Space windows; " +
      "x,y pixel clicks need a visible window and are the restricted route.",
  },
  {
    id: "semantic-text",
    support: "supported",
    verification: "automated test",
    tools: ["type_text"],
    permission: "accessibility",
    reason:
      "AXValue/selected-text insertion only; web content reports " +
      "effect:unverifiable and Electron web content refuses background delivery.",
  },
  {
    id: "semantic-set-value",
    support: "supported",
    verification: "automated test",
    tools: ["set_value"],
    permission: "accessibility",
    reason:
      "committed/not_committed/unproven readback distinguishes an ended edit " +
      "from an AX-only write; committed does not mean saved to disk.",
  },
  {
    id: "semantic-keys",
    support: "supported",
    verification: "automated test",
    tools: ["press_key"],
    permission: "accessibility",
    reason:
      "background delivery posts to the pid without raising the window; " +
      "menu key-equivalents may route through AX menu invocation or be " +
      "refused background_unavailable — never silently escalated.",
  },
  {
    id: "semantic-hotkey",
    support: "restricted",
    verification: "automated test",
    tools: ["hotkey"],
    permission: "accessibility",
    reason:
      "B01 excludes hotkey chords from default routes: chords can trigger " +
      "app-level commands with side effects beyond the target element, and " +
      "the driver itself reports effect:\"unverifiable\" for chords it " +
      "cannot prove. Requires per-call allowRestricted opt-in.",
  },
  {
    id: "semantic-scroll",
    support: "supported",
    verification: "automated test",
    tools: ["scroll"],
    permission: "accessibility",
    reason: null,
  },
  {
    id: "semantic-drag",
    support: "restricted",
    verification: "automated test",
    tools: ["drag"],
    permission: "accessibility",
    reason:
      "window-local pixel drag only — no element-token path exists, so drag " +
      "is never a default semantic route (B01: drag excluded from defaults).",
  },
  {
    id: "menu-invoke",
    support: "supported",
    verification: "automated test",
    tools: ["invoke_menu"],
    permission: "accessibility",
    reason:
      "exact menu paths only; disabled segments fail closed. Per-app " +
      "Automation consent may be required for scripting-interface saves " +
      "(automation_consent_required is a typed refusal, not a fallback).",
  },
  {
    id: "window-frame",
    support: "supported",
    verification: "automated test",
    tools: ["set_window_frame"],
    permission: "accessibility",
    reason:
      "sets the frame in list_windows desktop coordinates and verifies " +
      "through an independent readback — matches the windowops " +
      "before/after evidence shape.",
  },
  {
    id: "state-verify",
    support: "supported",
    verification: "automated test",
    tools: ["verify_state"],
    permission: "accessibility",
    reason:
      "predicate results are satisfied/unsatisfied/unknown; unknown never " +
      "implies success — maps to the backend's indeterminate verdict.",
  },
  {
    id: "session-lifecycle",
    support: "supported",
    verification: "automated test",
    tools: ["start_session", "end_session", "get_session", "list_sessions"],
    permission: "none",
    reason:
      "per-label lifecycle on the shared daemon; end_session runs cursor/" +
      "recording/config cleanup exactly once. `cua-driver stop` is never used.",
  },
  {
    id: "launch-background",
    support: "supported",
    verification: "automated test",
    tools: ["launch_app"],
    permission: "none",
    reason:
      "macOS background launch that does not front the app — the only launch " +
      "route this backend exposes. Whether AE may be launched at all remains " +
      "#636's admission decision, not this table's.",
  },
  {
    id: "foreground-delivery",
    support: "permission-required",
    verification: "unverified",
    tools: ["click", "type_text", "press_key", "hotkey", "bring_to_front"],
    permission: "accessibility",
    reason:
      "delivery_mode:foreground raises the window and sends real HID " +
      "transitions — visible control requiring the current interaction's " +
      "explicit authorization (#636). Off every default path.",
  },
  {
    id: "desktop-global",
    support: "permission-required",
    verification: "unverified",
    tools: ["get_desktop_state", "get_cursor_position", "move_cursor", "clipboard_read", "clipboard_write"],
    permission: "screen-recording",
    reason:
      "desktop-scope observation and input is the mutate-session class: it " +
      "can land in a foreign app. Requires global-input authorization this " +
      "contract does not grant; the backend refuses it by default.",
  },
  {
    id: "ime-composition",
    support: "unsupported",
    verification: "unsupported",
    tools: [],
    permission: "none",
    reason:
      "IME composition observation is ae-a8n's own contract " +
      "(src/input/composition-observe); Cua offers no composition surface " +
      "and is never substituted for it.",
  },
];

/** Look up one capability row; `undefined` means the id is not in the contract. */
export function cuaCapability(id: CuaCapabilityId): CuaCapability | undefined {
  return CUA_CAPABILITIES.find((capability) => capability.id === id);
}

/** Capabilities that may serve a default (non-elevated) route. */
export function cuaDefaultRouteCapabilities(): readonly CuaCapability[] {
  return CUA_CAPABILITIES.filter(
    (capability) => capability.support === "supported",
  );
}

/**
 * The platform a discovery ran on decides which rows can ever apply:
 * launch/menu scripting extras are macOS-shaped today; win32/linux rows
 * stay `unverified` until a qualified lane exists for them.
 */
export function cuaPlatformFor(host: NodeJS.Platform): CuaPlatform {
  return host === "darwin" || host === "win32" ? host : "linux";
}
