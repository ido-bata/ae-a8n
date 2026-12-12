/**
 * Which macOS login session a process belongs to, and how to run something
 * inside another user's session.
 *
 * The reason this exists: Apple Events and the Accessibility API are both
 * session-scoped. `osascript "tell application …"` addresses the After Effects
 * of the *calling* session — the one that owns the console, or the one the
 * process was started in. A test that intends to drive the After Effects of a
 * second OS user but runs its Apple Event from the first user's session
 * therefore drives a *different* After Effects (or starts one), and any GUI
 * fallback that follows would click on the physical desktop.
 *
 * So the driver must know, before it sends anything:
 *
 *   - which OS user owns the session it wants to talk to (`uid`),
 *   - which login session that is (`asid`, the login session id), and
 *   - whether the process sending is inside that session at all.
 *
 * Everything here fails closed: an unknown session is never treated as "the
 * one we want".
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { errorMessage } from "../../errors.js";

/** The kind of login session a uid has. */
export type MacSessionKind = "Aqua" | "Background" | "StandardIO" | "none";

export type MacSession = {
  /** The OS user the session belongs to. */
  readonly uid: number;
  /** The user's short name, for messages. */
  readonly username: string;
  /** The login session id. Null when the user has no session of this kind. */
  readonly asid: number | null;
  readonly kind: MacSessionKind;
};

/** A running application that owns a GUI connection. */
export type MacAppInstance = {
  /** The application name as the window server knows it (`After Effects`). */
  readonly name: string;
  readonly pid: number;
  readonly uid: number;
  /** The login session id the application lives in. */
  readonly asid: number | null;
  /**
   * The bundle identifier when `lsappinfo` reports one
   * (`com.adobe.AfterEffects.application`). Helpers that merely mention
   * "After Effects" in their name — e.g. Safari autofill helpers — carry
   * unrelated bundle ids, which is what lets census attribution tell the
   * real application apart from its bystanders.
   */
  readonly bundleId?: string;
};

export class MacSessionError extends Error {
  /** The runner classifies an adapter throw by this code (`cli.md` §5). */
  readonly code = "A8N-SESSION-005" as const;

  constructor(message: string) {
    super(message);
    this.name = "MacSessionError";
  }
}

/**
 * The `launchctl print gui/<uid>` document, as far as it is needed.
 *
 * ```
 * gui/<uid> = {
 *     type = login
 *     handle = <asid>
 *     session = Aqua
 *     …
 *         gui asid = <asid>
 * ```
 */
export function parseLaunchctlGuiSession(text: string): { asid: number | null; kind: MacSessionKind } {
  const kindMatch = /^\s*session = (\w+)\s*$/m.exec(text);
  const asidMatch = /\b(?:gui )?asid = (\d+)/.exec(text);
  const kindText = kindMatch?.[1];
  const kind: MacSessionKind =
    kindText === "Aqua" || kindText === "Background" || kindText === "StandardIO" ? kindText : "none";
  return { asid: asidMatch === null ? null : Number(asidMatch[1]), kind };
}

/**
 * `lsappinfo list` as one entry per application.
 *
 * The line that carries the identity is the process line:
 *
 * ```
 *     pid = <pid> token=[sess=<asid> pid=<pid> uid:<uid>,<uid>,<uid> g:<gid>,<gid> pV:<flags>] type="Foreground" …
 * ```
 *
 * `sess` is the login session id and `uid` the OS user, so one line answers
 * both questions the driver has about an application instance.
 */
export function parseLsappinfo(text: string): MacAppInstance[] {
  const apps: MacAppInstance[] = [];
  let name: string | null = null;
  let bundleId: string | undefined;
  for (const line of text.split("\n")) {
    const header = /^\s*\d+\) "(.*)" ASN:/.exec(line);
    if (header !== null) {
      name = header[1] as string;
      bundleId = undefined;
      continue;
    }
    const bundle = /^\s*bundleID="([^"]*)"/.exec(line);
    if (bundle !== null) {
      bundleId = bundle[1];
      continue;
    }
    const entry = /^\s*pid = (\d+)(?: token=\[sess=(\d+) pid=\d+ uid:(\d+))?/.exec(line);
    if (entry === null || name === null) {
      continue;
    }
    apps.push({
      name,
      pid: Number(entry[1]),
      asid: entry[2] === undefined ? null : Number(entry[2]),
      uid: entry[3] === undefined ? -1 : Number(entry[3]),
      ...(bundleId === undefined || bundleId === "" ? {} : { bundleId }),
    });
  }
  return apps;
}

/**
 * Deadline for the small session-inspection commands below. These run
 * synchronously inside callers that may be inside a bounded wait (e.g.
 * `record.stop`'s in-session `kill`, #473): an untimeout'd `launchctl`
 * or `stat` that never answers would freeze the event loop past every
 * promise-level deadline, so each gets a hard bound and fails closed.
 */
const SESSION_PROBE_TIMEOUT_MS = 10_000;

/** The user name of a uid, or `uid-<n>` when the directory service has no name. */
export function readUsername(uid: number): string {
  try {
    const out = execFileSync("id", ["-un", String(uid)], {
      encoding: "utf-8",
      timeout: SESSION_PROBE_TIMEOUT_MS,
    }).trim();
    return out.length > 0 ? out : `uid-${uid}`;
  } catch {
    return `uid-${uid}`;
  }
}

/**
 * The login session of a uid, as macOS reports it.
 *
 * Null when the user has no session in that domain: a user who is not logged
 * in has no Aqua session, and nothing can be delivered to them.
 */
export function readGuiSession(uid: number): MacSession | null {
  let text: string;
  try {
    text = execFileSync("launchctl", ["print", `gui/${uid}`], {
      encoding: "utf-8",
      timeout: SESSION_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  const { asid, kind } = parseLaunchctlGuiSession(text);
  if (kind === "none" && asid === null) {
    return null;
  }
  return { uid, username: readUsername(uid), asid, kind };
}

/**
 * Why `readGuiSession(uid)` could not answer, or null when it could.
 *
 * A null from `readGuiSession` means "no session" only the caller knows; the
 * same null covers "macOS refused this process the right to ask", which is a
 * different problem with a different fix. This reports what `launchctl` said
 * so a caller can tell them apart instead of telling a logged-in user to log
 * in again.
 */
export function readGuiSessionFailure(uid: number): string | null {
  try {
    execFileSync("launchctl", ["print", `gui/${uid}`], {
      encoding: "utf-8",
      timeout: SESSION_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return null;
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const text =
      typeof stderr === "string"
        ? stderr
        : stderr instanceof Buffer
          ? stderr.toString("utf-8")
          : "";
    return text.trim().length > 0 ? text.trim() : errorMessage(error);
  }
}

/**
 * The uid that owns the console session — the screen the human is looking at.
 *
 * -1 when it cannot be read. A GUI action in this session reaches the
 * person's own desktop, which is exactly what the isolated session exists to
 * avoid.
 */
export function consoleSessionUid(): number {
  try {
    const out = execFileSync("stat", ["-f", "%u", "/dev/console"], {
      encoding: "utf-8",
      timeout: SESSION_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const uid = Number(out);
    return Number.isInteger(uid) ? uid : -1;
  } catch {
    return -1;
  }
}

/** The session of the user this process runs as. */
export function currentSession(): MacSession {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const session = readGuiSession(uid);
  return session ?? { uid, username: readUsername(uid), asid: null, kind: "none" };
}

/** Every application instance the window server knows, with its session. */
export function listAppInstances(): MacAppInstance[] {
  let text: string;
  try {
    text = execFileSync("lsappinfo", ["list"], {
      encoding: "utf-8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return [];
  }
  return parseLsappinfo(text);
}

/**
 * Whether this process can act inside `target`'s session.
 *
 * A process is inside a session when it runs as the session's user. macOS
 * gives a user at most one Aqua session, so the uid decides; the session id
 * is only the evidence.
 */
export function isInsideSession(target: MacSession): boolean {
  const self = currentSession();
  if (self.uid !== target.uid) {
    return false;
  }
  if (target.asid === null || self.asid === null) {
    // Without a session id on both sides the identity cannot be proven; the
    // caller must fail closed rather than assume.
    return false;
  }
  return target.asid === self.asid;
}

/** Whether this process is root, and may therefore enter another user's session. */
export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

export type SessionCommandResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the deadline stopped the command (`error.killed`). */
  readonly timedOut: boolean;
};

/**
 * Runs a command inside `target`'s session.
 *
 * Two ways in, and nothing else:
 *
 *   - the process is already inside that session: the command runs directly;
 *   - the process is root: `launchctl asuser <uid>` enters the user's session
 *     for it.
 *
 * Anything else is refused. The failure that matters is the one this avoids:
 * a command meant for the isolated test session landing on the console
 * user's desktop.
 */
export function runInSession(
  target: MacSession,
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly input?: string } = {},
): SessionCommandResult {
  const inside = isInsideSession(target);
  let child: SessionCommandResult;
  if (inside) {
    child = run(command, args, options);
  } else if (isRoot()) {
    child = run("launchctl", ["asuser", String(target.uid), command, ...args], options);
  } else {
    throw new MacSessionError(
      `cannot run ${command} in the session of ${target.username} (uid ${target.uid}): this process runs as ` +
        `uid ${currentSession().uid} and is not root, so it cannot enter another user's session. ` +
        "Run the test from inside that user's session, or as root with launchctl asuser. " +
        "No command was sent to the console session.",
    );
  }
  return child;
}

/**
 * Starts a command inside `target`'s session, the same way `runInSession` does.
 *
 * The transport needs a child process rather than a blocking call: the
 * Apple Event it sends may take minutes to answer, and the caller's deadline
 * has to be able to stop *waiting* for it.
 */
export function spawnInSession(
  target: MacSession,
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly onStderr?: (chunk: string) => void;
    readonly onClose?: (code: number | null, stderr: string) => void;
    readonly onError?: (error: Error) => void;
  } = {},
): void {
  const inside = isInsideSession(target);
  let child: ChildProcess;
  if (inside) {
    child = spawn(command, [...args], {
      cwd: options.cwd ?? "/",
      stdio: ["ignore", "ignore", "pipe"],
    });
  } else if (isRoot()) {
    child = spawn("launchctl", ["asuser", String(target.uid), command, ...args], {
      cwd: options.cwd ?? "/",
      stdio: ["ignore", "ignore", "pipe"],
    });
  } else {
    throw new MacSessionError(
      `cannot run ${command} in the session of ${target.username} (uid ${target.uid}): this process runs as ` +
        `uid ${currentSession().uid} and is not root, so it cannot enter another user's session. ` +
        "Run the test from inside that user's session, or as root with launchctl asuser. " +
        "No command was sent to the console session.",
    );
  }
  let stderr = "";
  child.stderr?.setEncoding("utf-8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
    options.onStderr?.(chunk);
  });
  child.on("error", (error: Error) => options.onError?.(error));
  child.on("close", (code) => options.onClose?.(code, stderr));
}

/**
 * Starts a command inside `target`'s session and returns the child process
 * without waiting for it to exit.
 *
 * Unlike `spawnInSession`, this returns the child so the caller can remember
 * the pid of the process it actually created. `launchctl asuser <uid> <cmd>`
 * execs the command in place rather than forking a wrapper that would own a
 * different pid (verified locally: the spawned child's pid was the command's),
 * so `child.pid` is the started application's own pid. That is what lets a
 * transport tie an After Effects it observes to the process it started.
 *
 * The same two ways in as `runInSession`, and nothing else: the process is
 * already inside the session, or it is root and enters with `launchctl`. Any
 * other caller is refused, so a start meant for the isolated session can never
 * land on the console user's desktop.
 */
export function startInSession(
  target: MacSession,
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    /**
     * Receives stderr chunks when given; without it stderr is discarded.
     * The recording backend (#382) needs helper diagnostics for honest
     * failure reports — stdout stays ignored either way.
     */
    readonly onStderr?: (chunk: string) => void;
  } = {},
): ChildProcess {
  const stdio: ["ignore", "ignore", "pipe"] | "ignore" = options.onStderr === undefined
    ? "ignore"
    : ["ignore", "ignore", "pipe"];
  let child: ChildProcess;
  if (isInsideSession(target)) {
    child = spawn(command, [...args], {
      cwd: options.cwd ?? "/",
      detached: true,
      stdio,
    });
  } else if (isRoot()) {
    child = spawn("launchctl", ["asuser", String(target.uid), command, ...args], {
      cwd: options.cwd ?? "/",
      detached: true,
      stdio,
    });
  } else {
    throw new MacSessionError(
      `cannot start ${command} in the session of ${target.username} (uid ${target.uid}): this process runs as ` +
        `uid ${currentSession().uid} and is not root, so it cannot enter another user's session. ` +
        "Run the test from inside that user's session, or as root with launchctl asuser. " +
        "Nothing was started in the console session.",
    );
  }
  if (options.onStderr !== undefined) {
    child.stderr?.setEncoding("utf-8");
    child.stderr?.on("data", (chunk: string) => options.onStderr?.(chunk));
  }
  return child;
}

function run(
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly input?: string },
): SessionCommandResult {
  try {
    const stdout = execFileSync(command, [...args], {
      encoding: "utf-8",
      timeout: options.timeoutMs ?? 30_000,
      input: options.input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "", timedOut: false };
  } catch (error) {
    const failure = error as {
      status?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
      killed?: boolean;
    };
    return {
      status: typeof failure.status === "number" ? failure.status : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "",
      // Only Node stopping the child at its deadline sets `killed`; a child
      // that was signalled from outside is not a timeout.
      timedOut: failure.killed === true,
    };
  }
}
