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

import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

import { errorMessage } from "../errors.js";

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
  readonly timedOut: boolean;
};

export class CuaProbeTimeout extends Error {
  constructor() {
    super("Cua discovery deadline expired");
    this.name = "CuaProbeTimeout";
  }
}

export function runCuaProbeCommand(
  argv: readonly string[],
  deadline: number,
  bin = "cua-driver",
  exec?: CuaExec,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      reject(new CuaProbeTimeout());
      return;
    }

    let child: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const expire = () => {
      if (settled) return;
      const left = deadline - performance.now();
      if (left > 0) {
        timer = setTimeout(expire, Math.ceil(left));
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new CuaProbeTimeout());
      if (child === undefined) return;
      try {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // The CLI may already have exited; discovery does not assert it was stopped.
      } finally {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    };
    const complete = (error: unknown, stdout: string, stderr: string) => {
      if (settled) return;
      if (performance.now() >= deadline) {
        expire();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error === null) resolve({ stdout, stderr });
      else reject(error instanceof Error ? error : new Error(errorMessage(error)));
    };
    const maxBuffer = 4 * 1024 * 1024;
    timer = setTimeout(expire, Math.ceil(remaining));
    try {
      if (exec === undefined) {
        child = execFile(bin, [...argv], { maxBuffer, encoding: "utf-8" }, complete);
      } else {
        void exec(bin, argv, { timeout: Math.ceil(remaining), maxBuffer, encoding: "utf-8" }).then(
          ({ stdout, stderr }) => complete(null, stdout, stderr),
          (error: unknown) => complete(error, "", ""),
        );
      }
    } catch (error) {
      complete(error, "", "");
    }
  });
}

function daemonStatus(stdout: string): boolean | null {
  const text = stdout.trim();
  if (/^Cua Driver daemon is running\r?\n/.test(text) && /^[ \t]+pid: [1-9]\d*\s*$/m.test(text)) return true;
  if (text === "Cua Driver daemon is not running") return false;
  return null;
}

/**
 * Probe version and plain-text daemon status. Permissions are optional:
 * that CLI command can start the service and is not used by public discovery.
 */
export async function probeCuaDriver(options: {
  readonly bin?: string;
  readonly exec?: CuaExec;
  readonly deadline?: number;
  readonly permissions?: boolean;
  readonly expectedVersion?: string;
} = {}): Promise<CuaDiscovery> {
  const deadline = options.deadline ?? performance.now() + 15_000;
  const run = (argv: string[]) => runCuaProbeCommand(argv, deadline, options.bin, options.exec);
  let version: string | null = null;
  let daemonRunning: boolean | null = null;
  let accessibility: boolean | null = null;
  let screenRecording: boolean | null = null;
  let detail: string | null = null;
  let timedOut = false;
  try {
    const rawVersion = (await run(["--version"])).stdout.trim();
    if (!/^cua-driver \S+$/.test(rawVersion)) {
      detail = "Unrecognized cua-driver --version output";
    } else {
      version = rawVersion;
      if (options.expectedVersion === undefined || version === options.expectedVersion) {
        daemonRunning = daemonStatus((await run(["status"])).stdout);
        if (daemonRunning === null) detail = "Unrecognized cua-driver status output";
      }
    }
    if (daemonRunning === true && options.permissions === true) {
      const { stdout } = await run(["permissions", "status", "--json"]);
      const parsed = JSON.parse(stdout) as {
        accessibility?: unknown;
        screen_recording?: unknown;
      };
      accessibility = typeof parsed.accessibility === "boolean" ? parsed.accessibility : null;
      screenRecording =
        typeof parsed.screen_recording === "boolean" ? parsed.screen_recording : null;
    }
  } catch (error) {
    timedOut = error instanceof CuaProbeTimeout;
    detail = error instanceof Error ? error.message : String(error);
  }

  return {
    available: version !== null,
    version,
    daemonRunning,
    accessibility,
    screenRecording,
    detail,
    timedOut,
  };
}
