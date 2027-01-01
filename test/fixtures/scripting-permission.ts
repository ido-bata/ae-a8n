import type { AeScriptingPermission } from "../../src/platform/darwin/scripting-permission.js";

/**
 * Fixture scripting permission for transport tests (issue #650).
 *
 * `ScriptInvocationTransport.launch()` consults `macScriptingPermission`
 * before starting or adopting a macOS host. Tests inject this fixture so the
 * launch check never reads the host's real AE prefs — a developer machine
 * with `Pref_SCRIPTING_FILE_NETWORK_SECURITY = "0"` must not turn the suite
 * red, and a machine without AE prefs must not turn it green for the wrong
 * reason.
 */
export const ALLOWED_SCRIPTING_PERMISSION: AeScriptingPermission = {
  state: "allowed",
  prefsDir: "/fixture/Library/Preferences/Adobe/After Effects/26.5",
  prefValue: "1",
};
