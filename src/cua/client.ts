/**
 * The Cua Driver transport port and its CLI subprocess implementation
 * (#637).
 *
 * `CuaClient` is the only seam the backend talks through: one `call`
 * per driver tool invocation, structured result or typed transport
 * failure. Implementations are injected — tests use fakes, production
 * uses `CuaCliClient`, which shells out to `cua-driver call <tool>
 * <json>` against the running daemon. There is no in-process driver
 * binding and no required runtime dependency: a host without the
 * binary gets `backend-lost`/`unavailable` from discovery, and every
 * call fails typed rather than falling back.
 *
 * Why subprocess and not the MCP HTTP endpoint: the CLI is the
 * driver's documented stable surface (`cua-driver call`), needs no
 * bearer token management, and its JSON-on-stdout contract is what
 * `describe`/`list-tools` already advertise. The MCP endpoint stays an
 * option for a later ticket if call latency ever matters.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Minimal subprocess seam — tests inject fakes, production uses Node's execFile. */
export type CuaExecOptions = {
  readonly timeout?: number;
  readonly maxBuffer?: number;
  readonly encoding?: BufferEncoding;
};

export type CuaExec = (
  file: string,
  args: readonly string[],
  options: CuaExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

const nodeExec: CuaExec = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    encoding: "utf-8",
  });
  return { stdout: result.stdout, stderr: result.stderr };
};

/** What one tool call returns, normalized across transports. */
export type CuaRawResult =
  | { readonly ok: true; readonly structured: unknown }
  | {
      readonly ok: false;
      readonly error: {
        /** Driver-side refusal code when the daemon named one. */
        readonly code?: string;
        readonly message: string;
        /** True when the failure is transport-level (spawn/timeout/parse), not a driver verdict. */
        readonly transport: boolean;
      };
    };

/** The injected transport the backend depends on. */
export type CuaClient = {
  call(
    tool: string,
    args: Record<string, unknown>,
    opts?: { readonly timeoutMs?: number },
  ): Promise<CuaRawResult>;
};

/** Options for the CLI client. */
export type CuaCliClientOptions = {
  /** Path or name of the cua-driver binary. Default `"cua-driver"` (PATH lookup). */
  readonly bin?: string;
  /** Daemon socket override, forwarded as `--socket`. */
  readonly socket?: string;
  /** Per-call timeout; the subprocess is killed past it. Default 30s. */
  readonly timeoutMs?: number;
  /** Test seam: replaces execFile. */
  readonly exec?: CuaExec;
};

const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/**
 * `cua-driver call <tool> '<json>'` — the daemon returns the tool's
 * structured content as JSON on stdout. Non-zero exit, missing daemon,
 * or unparseable output are transport failures; a structured driver
 * refusal still arrives as `ok:true` with the refusal inside, which is
 * why the backend inspects `effect`/error fields rather than the exit
 * code alone.
 */
export class CuaCliClient implements CuaClient {
  readonly #bin: string;
  readonly #socket: string | undefined;
  readonly #timeoutMs: number;
  readonly #exec: CuaExec;

  constructor(options: CuaCliClientOptions = {}) {
    this.#bin = options.bin ?? "cua-driver";
    this.#socket = options.socket;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.#exec = options.exec ?? nodeExec;
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    opts?: { readonly timeoutMs?: number },
  ): Promise<CuaRawResult> {
    const argv = ["call"];
    if (this.#socket !== undefined) {
      argv.push("--socket", this.#socket);
    }
    argv.push(tool, JSON.stringify(args));
    try {
      const { stdout } = await this.#exec(this.#bin, argv, {
        timeout: opts?.timeoutMs ?? this.#timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf-8",
      });
      return { ok: true, structured: parseDriverJson(stdout) };
    } catch (error) {
      const code = driverErrorCode(error);
      return {
        ok: false,
        error: {
          ...(code === undefined ? {} : { code }),
          message: error instanceof Error ? error.message : String(error),
          transport: true,
        },
      };
    }
  }
}

function parseDriverJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // The CLI also prints human diagnostics around the JSON on some
    // paths; take the outermost JSON value when one is present.
    const start = trimmed.search(/[{[]/);
    if (start < 0) {
      return { unparsed: trimmed.slice(0, 4000) };
    }
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      return { unparsed: trimmed.slice(0, 4000) };
    }
  }
}

function driverErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

/** What discovery learned about the driver on this host. */
export type CuaDiscovery = {
  /** The binary answered `--version`; false means no usable driver. */
  readonly available: boolean;
  /** `cua-driver --version` output, e.g. "cua-driver 0.73.7". */
  readonly version: string | null;
  /** Daemon liveness from `cua-driver status`. */
  readonly daemonRunning: boolean | null;
  /** TCC accessibility grant, when `permissions status` answered. */
  readonly accessibility: boolean | null;
  /** TCC screen-recording grant, when answered. */
  readonly screenRecording: boolean | null;
  /** Why discovery could not answer fully — evidence, never a guess. */
  readonly detail: string | null;
};

/**
 * Probe the driver without mutating anything: `--version`, `status`,
 * `permissions status`. Every step is independent and fail-soft —
 * discovery reports what it could verify and names what it could not,
 * so a partially broken install surfaces as data instead of an exception.
 */
export async function probeCuaDriver(options: {
  readonly bin?: string;
  readonly exec?: CuaExec;
} = {}): Promise<CuaDiscovery> {
  const bin = options.bin ?? "cua-driver";
  const exec = options.exec ?? nodeExec;
  const run = async (argv: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
    try {
      const { stdout, stderr } = await exec(bin, argv, {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf-8",
      });
      return { ok: true, stdout, stderr };
    } catch (error) {
      const raw =
        typeof error === "object" && error !== null && "stdout" in error
          ? (error as { stdout?: unknown }).stdout
          : undefined;
      const stdout =
        typeof raw === "string"
          ? raw
          : raw instanceof Uint8Array
            ? new TextDecoder("utf-8").decode(raw)
            : "";
      return { ok: false, stdout, stderr: error instanceof Error ? error.message : String(error) };
    }
  };

  const versionRun = await run(["--version"]);
  if (!versionRun.ok) {
    return {
      available: false,
      version: null,
      daemonRunning: null,
      accessibility: null,
      screenRecording: null,
      detail: `cua-driver --version failed: ${versionRun.stderr || versionRun.stdout}`.trim(),
    };
  }
  const version = versionRun.stdout.trim().split("\n")[0] ?? null;

  const statusRun = await run(["status", "--json"]);
  let daemonRunning: boolean | null = null;
  if (statusRun.ok) {
    try {
      const parsed = JSON.parse(statusRun.stdout) as { daemon_running?: unknown };
      daemonRunning = typeof parsed.daemon_running === "boolean" ? parsed.daemon_running : null;
    } catch {
      daemonRunning = null;
    }
  }

  const permsRun = await run(["permissions", "status", "--json"]);
  let accessibility: boolean | null = null;
  let screenRecording: boolean | null = null;
  if (permsRun.ok) {
    try {
      const parsed = JSON.parse(permsRun.stdout) as {
        accessibility?: unknown;
        screen_recording?: unknown;
      };
      accessibility = typeof parsed.accessibility === "boolean" ? parsed.accessibility : null;
      screenRecording =
        typeof parsed.screen_recording === "boolean" ? parsed.screen_recording : null;
    } catch {
      // leave nulls — unanswerable is reported, not guessed
    }
  }

  return {
    available: true,
    version,
    daemonRunning,
    accessibility,
    screenRecording,
    detail: null,
  };
}
