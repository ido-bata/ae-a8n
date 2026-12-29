import { CUA_DRIVER_EVALUATED_VERSION } from "./capabilities.js";
import { CuaProbeTimeout, probeCuaDriver, runCuaProbeCommand } from "./client.js";

const TOOL_SCHEMAS = {
  list_windows: { properties: { pid: "integer", session: "string" }, required: [] },
  get_window_state: {
    properties: { pid: "integer", window_id: "integer", session: "string", include_screenshot: "boolean" },
    required: ["pid", "window_id"],
  },
  end_session: { properties: { session: "string" }, required: [] },
} as const;

type DiscoveryTool = keyof typeof TOOL_SCHEMAS;

type DiagnosisVerdict =
  | { readonly verdict: "discovered"; readonly code: "target-unverified" }
  | { readonly verdict: "refused"; readonly code: "unsupported-platform" | "invalid-options" }
  | {
      readonly verdict: "unavailable";
      readonly code: "binary-unavailable" | "version-mismatch" | "daemon-stopped" | "discovery-failed" | "schema-unsupported";
    }
  | { readonly verdict: "timed-out"; readonly code: "deadline-exceeded" };

export type CuaDiagnosis = DiagnosisVerdict & {
  readonly version: string | null;
  readonly daemonRunning: boolean | null;
  /** `true` means the CLI advertised the expected inputs, not that the tool was executed. */
  readonly advertisedTools: Readonly<Record<DiscoveryTool, boolean | null>>;
  readonly nextAction: string;
};

/**
 * Checks the local macOS Cua Driver CLI and the advertised input schemas.
 * Does not start a daemon, open a session, inspect OS permissions or contact any window.
 */
export async function diagnoseCua(options: { readonly timeoutMs?: number } = {}): Promise<CuaDiagnosis> {
  const started = performance.now();
  let version: string | null = null;
  let daemonRunning: boolean | null = null;
  const advertisedTools: Record<DiscoveryTool, boolean | null> = {
    list_windows: null, get_window_state: null, end_session: null,
  };
  const result = (
    verdict: DiagnosisVerdict,
    nextAction: string,
  ): CuaDiagnosis => ({ ...verdict, version, daemonRunning, advertisedTools, nextAction });
  const expired = () => result(
    { verdict: "timed-out", code: "deadline-exceeded" },
    "Check local Cua Driver responsiveness before running discovery again.",
  );

  if (!isRecord(options) || Reflect.ownKeys(options).some((key) => key !== "timeoutMs")) {
    return result({ verdict: "refused", code: "invalid-options" }, "Pass only timeoutMs; discovery does not accept a target or transport.");
  }
  const timeoutMs = options.timeoutMs === undefined ? 3_000 : options.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    return result({ verdict: "refused", code: "invalid-options" }, "Use a finite timeoutMs between 1 and 30000.");
  }
  if (process.platform !== "darwin") {
    return result({ verdict: "refused", code: "unsupported-platform" }, "Cua discovery is evaluated on macOS only.");
  }

  const deadline = started + timeoutMs;
  const expectedVersion = `cua-driver ${CUA_DRIVER_EVALUATED_VERSION}`;
  const discovery = await probeCuaDriver({ deadline, expectedVersion, permissions: false });
  version = discovery.version;
  daemonRunning = discovery.daemonRunning;
  if (discovery.timedOut) return expired();
  if (version === null) {
    return result({ verdict: "unavailable", code: "binary-unavailable" }, `Check that ${expectedVersion} is installed on PATH.`);
  }
  if (version !== expectedVersion) {
    return result({ verdict: "unavailable", code: "version-mismatch" }, `Use the evaluated ${expectedVersion} before relying on these schemas.`);
  }
  if (daemonRunning === false) {
    return result({ verdict: "unavailable", code: "daemon-stopped" }, "Use an already running Cua Driver service. Discovery does not start it.");
  }
  if (daemonRunning !== true) {
    return result({ verdict: "unavailable", code: "discovery-failed" }, "Check the installed CLI's daemon status. No Cua tool was called.");
  }

  for (const tool of Object.keys(TOOL_SCHEMAS) as DiscoveryTool[]) {
    try {
      const { stdout } = await runCuaProbeCommand(["describe", tool], deadline);
      advertisedTools[tool] = matchesToolSchema(tool, stdout);
    } catch (error) {
      if (error instanceof CuaProbeTimeout) return expired();
      return result({ verdict: "unavailable", code: "discovery-failed" }, `Check why cua-driver describe ${tool} did not complete successfully.`);
    }
    if (performance.now() >= deadline) return expired();
  }

  if (Object.values(advertisedTools).some((available) => available !== true)) {
    return result({ verdict: "unavailable", code: "schema-unsupported" }, "Check the installed Cua Driver tool schemas against the evaluated version.");
  }
  return result(
    { verdict: "discovered", code: "target-unverified" },
    "CLI discovery succeeded. Do not observe or operate a window without separately verified target identity and admission.",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesToolSchema(tool: DiscoveryTool, stdout: string): boolean {
  const description = stdout.trim().replaceAll("\r\n", "\n");
  if (!description.startsWith(`name: ${tool}\n`)) return false;
  const marker = "\ninput_schema:\n";
  const offset = description.indexOf(marker);
  if (offset === -1) return false;
  let schema: unknown;
  try {
    schema = JSON.parse(description.slice(offset + marker.length));
  } catch {
    return false;
  }
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return false;
  const expected = TOOL_SCHEMAS[tool];
  const required = schema.required === undefined ? [] : schema.required;
  if (!Array.isArray(required) || required.length !== expected.required.length ||
      !expected.required.every((field) => required.includes(field))) return false;
  const properties = schema.properties;
  return Object.entries(expected.properties).every(([field, type]) => {
    const property = properties[field];
    return isRecord(property) && property.type === type;
  });
}
