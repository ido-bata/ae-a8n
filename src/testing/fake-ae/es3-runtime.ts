/**
 * The ES3 surface After Effects hands a host script.
 *
 * `host/a8n.js` is written against these globals and nothing else. The
 * real peer supplies Adobe's implementations; this module supplies ones with
 * the same observable behaviour, so the host script runs unmodified in tests.
 *
 * Host scripts are evaluated in a `node:vm` context rather than this module's
 * own scope, so that top-level `var` declarations land on a fresh global the
 * way they do in ExtendScript. Two consequences are deliberate:
 *
 * - The context's native `JSON` is removed by default. Real ExtendScript has
 *   no `JSON`, so keeping it would make every test exercise a code path that
 *   never runs in production. The bundled ES3 codec is the path under test.
 * - Objects crossing the boundary are compared structurally, never by identity
 *   against outer-realm constructors.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join as joinPath } from "node:path";
import vm from "node:vm";

/** Adobe's `CloseOptions` enum, which the host script references. */
export const CloseOptions = {
  DO_NOT_SAVE_CHANGES: 0,
  SAVE_CHANGES: 1,
} as const;

export class FakeFolder {
  readonly fsName: string;

  constructor(fsName: string) {
    this.fsName = fsName;
  }

  get exists(): boolean {
    return existsSync(this.fsName);
  }

  get parent(): FakeFolder {
    return new FakeFolder(dirname(this.fsName));
  }

  get isDirectory(): boolean {
    try {
      return statSync(this.fsName).isDirectory();
    } catch {
      return false;
    }
  }

  get modified(): Date {
    try {
      return statSync(this.fsName).mtime;
    } catch {
      return new Date(0);
    }
  }

  getFiles(mask?: string): FakeFile[] {
    if (!this.exists) {
      return [];
    }
    // ExtendScript's mask is a `*.ext` glob; anything else is ignored, as a
    // real host ignores masks it does not understand.
    const suffix = mask !== undefined && mask.startsWith("*.") ? mask.slice(1) : null;
    return readdirSync(this.fsName)
      .filter((name) => !name.startsWith("."))
      .filter((name) => suffix === null || name.endsWith(suffix))
      .map((name) => new FakeFile(joinPath(this.fsName, name)))
      .filter((file) => file.exists && !file.isDirectory);
  }

  /** ExtendScript reports failure by returning false, not by throwing. */
  create(): boolean {
    if (this.exists) {
      return true;
    }
    try {
      mkdirSync(this.fsName, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }
}

export class FakeFile {
  readonly fsName: string;
  encoding = "UTF-8";
  #handle: "r" | "w" | null = null;
  #position = 0;

  constructor(fsName: string) {
    this.fsName = fsName;
  }

  get exists(): boolean {
    return existsSync(this.fsName);
  }

  get name(): string {
    return basename(this.fsName);
  }

  get parent(): FakeFolder {
    return new FakeFolder(dirname(this.fsName));
  }

  get isDirectory(): boolean {
    try {
      return statSync(this.fsName).isDirectory();
    } catch {
      return false;
    }
  }

  get modified(): Date {
    try {
      return statSync(this.fsName).mtime;
    } catch {
      return new Date(0);
    }
  }

  open(mode: "r" | "w"): boolean {
    if (mode === "w") {
      // Truncate on open, matching ExtendScript's write mode.
      writeFileSync(this.fsName, "");
    } else if (!this.exists) {
      return false;
    }
    this.#handle = mode;
    this.#position = 0;
    return true;
  }

  /** Size in bytes, as ExtendScript's `File.length`. */
  get length(): number {
    try {
      return statSync(this.fsName).size;
    } catch {
      return -1;
    }
  }

  seek(position: number, mode = 0): boolean {
    const base = mode === 1 ? this.#position : mode === 2 ? this.length : 0;
    this.#position = Math.max(0, base + position);
    return true;
  }

  /**
   * Reads from the current position. With `encoding = "BINARY"` each byte is
   * one character, as in ExtendScript; otherwise the text is UTF-8.
   */
  read(count?: number): string {
    if (this.#handle !== "r") {
      throw new Error("file is not open for reading: " + this.fsName);
    }
    const bytes = readFileSync(this.fsName);
    const end = count === undefined ? bytes.length : Math.min(bytes.length, this.#position + count);
    const slice = bytes.subarray(this.#position, end);
    this.#position = end;
    return this.encoding === "BINARY" ? slice.toString("latin1") : slice.toString("utf-8");
  }

  write(text: string): boolean {
    if (this.#handle !== "w") {
      throw new Error("file is not open for writing: " + this.fsName);
    }
    if (writeFailuresRemaining > 0) {
      writeFailuresRemaining -= 1;
      return false;
    }
    writeFileSync(this.fsName, text, "utf-8");
    return true;
  }

  close(): boolean {
    const wasWriting = this.#handle === "w";
    this.#handle = null;
    if (wasWriting) {
      const scoped = closeFailuresByPath.get(this.fsName);
      if (scoped !== undefined && scoped > 0) {
        closeFailuresByPath.set(this.fsName, scoped - 1);
        return false;
      }
      if (closeFailuresRemaining > 0) {
        closeFailuresRemaining -= 1;
        return false;
      }
    }
    return true;
  }

  remove(): boolean {
    rmSync(this.fsName, { force: true });
    return true;
  }

  /**
   * Matches ExtendScript: the argument is a new *name*, and the file stays in
   * its directory. A path is refused with `false` — that is what real AE does
   * (observed on 26.5x89), and accepting one here is what let a host that
   * passed full paths look atomic under test while never being so on a host.
   */
  rename(newName: string): boolean {
    if (renameFailuresRemaining > 0) {
      renameFailuresRemaining -= 1;
      return false;
    }
    if (newName.length === 0 || /[\\/]/.test(newName)) {
      return false;
    }
    try {
      renameSync(this.fsName, joinPath(dirname(this.fsName), newName));
      renameSuccesses += 1;
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Fault injection for the host's publication step.
 *
 * The host publishes its result by rename and falls back to a direct write
 * when that fails. That fallback is the one path where a reader can observe a
 * half-written file, so it needs to be *executed* in tests rather than argued
 * about. This makes `File.rename` fail on demand, which is the only way to
 * reach it from outside the host script.
 */
let renameFailuresRemaining = 0;
let renameSuccesses = 0;
let writeFailuresRemaining = 0;
let closeFailuresRemaining = 0;
/** Close failures scoped to one file path, for faults a count cannot aim at. */
const closeFailuresByPath = new Map<string, number>();

/** Emulate ExtendScript File.write/close returning false without throwing. */
export function failNextFileWrites(count: number): void {
  writeFailuresRemaining = count;
}

export function failNextFileCloses(count: number): void {
  closeFailuresRemaining = count;
}

/**
 * Make `File.close` return false only for the file at `fsName` — the next
 * `count` times it is closed for writing. Other files (the request read,
 * the result staging file) close normally, which a global count cannot
 * express.
 */
export function failFileClosesAt(fsName: string, count: number): void {
  closeFailuresByPath.set(fsName, count);
}

export function resetFileFaults(): void {
  writeFailuresRemaining = 0;
  closeFailuresRemaining = 0;
  closeFailuresByPath.clear();
}

/** Make the next `count` `File.rename` calls return false. */
export function failNextRenames(count: number): void {
  renameFailuresRemaining = count;
}

export function resetRenameFaults(): void {
  renameFailuresRemaining = 0;
  renameSuccesses = 0;
}

/**
 * `File.rename` calls that succeeded since the last reset. A publication that
 * fell back to a direct write leaves this unchanged, so a test can tell the
 * atomic path from the fallback even though both leave no `.part` behind.
 */
export function renamesSucceeded(): number {
  return renameSuccesses;
}

export function renamesFailed(): number {
  return renameFailuresRemaining;
}

export type HostGlobals = Record<string, unknown> & {
  File: typeof FakeFile;
  Folder: typeof FakeFolder;
};

export type RunHostOptions = {
  /**
   * Leave the context's built-in `JSON` in place. Off by default: the host
   * must be tested on the codec it will actually use inside After Effects.
   */
  readonly nativeJson?: boolean;
  /**
   * Install this as the global `JSON` instead. A real AE engine can carry one
   * that some other extension put there (observed: a Babel-built polyfill,
   * present only after startup), so the host must not depend on it.
   */
  readonly foreignJson?: unknown;
  /**
   * What `$.global` is. A real engine's global object outlives every script run
   * in it; the fake's per-run sandbox does not, so a transport that wants state
   * to persist passes the same object each time.
   */
  readonly engineGlobal?: Record<string, unknown>;
  /**
   * The process env behind `$.getenv` / `$.setenv`. Pass the same
   * map to every invocation so a variable outlives the script that set it, as
   * it does in a real AE process. Defaults to an empty one per run.
   */
  readonly env?: Map<string, string>;
  /**
   * Called for every `alert()` the host script makes.
   *
   * A real `alert` blocks until a human closes the dialog; the fake cannot
   * block, so it reports and carries on. The messages are collected so a
   * test can assert that the host asked for a dialog at all.
   */
  readonly onAlert?: (message: string) => void;
};

export type RunHostResult =
  | { success: true; globals: Record<string, unknown> }
  | { success: false; error: Error; globals: Record<string, unknown> };

/**
 * Gives a context's `Object.prototype` the non-enumerable members a real AE's
 * has (observed on 26.5x89): operator-overload functions named "+", "-", "*"
 * and "/", plus `toSource`, `watch`, `unwatch` and `reflect`. Any `table[key]`
 * lookup whose key can be one of those finds a value that is not in the table.
 */
function installExtendScriptPrototype(target: vm.Context): void {
  vm.runInContext(
    `(function () {
      var names = ["+", "-", "*", "/", "toSource", "watch", "unwatch"];
      for (var i = 0; i < names.length; i++) {
        Object.defineProperty(Object.prototype, names[i], {
          value: function () { throw new Error("ExtendScript Object.prototype member called"); },
          enumerable: false, writable: true, configurable: true
        });
      }
      Object.defineProperty(Object.prototype, "reflect", {
        value: {}, enumerable: false, writable: true, configurable: true
      });
    })();`,
    target,
  );
}

/**
 * Evaluates a host script the way ExtendScript evaluates a JSX file: its
 * top-level `var`s become globals.
 *
 * `$.evalFile` follows what a real AE does (observed on 26.5x89): called from
 * the top level of a script, the included file's `var`s land on the global
 * object; called from inside a function, they stay in that function's scope
 * and never reach the global. Either way the call returns the included
 * file's completion value. The fake approximates "inside a function" as "from
 * inside a file that was itself included", which is where the host calls it.
 */
export function runHostScript(
  scriptPath: string,
  globals: HostGlobals,
  options: RunHostOptions = {},
): RunHostResult {
  const sandbox: Record<string, unknown> = { ...globals };
  const context = vm.createContext(sandbox);
  let includeDepth = 0;
  const env = options.env ?? new Map<string, string>();

  const removeJson = (target: vm.Context): void => {
    if (options.nativeJson !== true) {
      // Run inside the context so the reference is taken in that realm.
      vm.runInContext("var JSON = undefined;", target);
    }
  };

  const isolatedContext = (): vm.Context => {
    const isolated = vm.createContext({ ...sandbox });
    removeJson(isolated);
    installExtendScriptPrototype(isolated);
    return isolated;
  };

  // ExtendScript's `$.evalFile` takes a path string or a File, and `$.fileName`
  // tracks whichever file is currently executing — so a script that resolves a
  // sibling include sees its own directory, not the caller's. Both behaviours
  // are load-bearing for the host script.
  const dollar: {
    readonly __a8nFakeRuntime: true;
    evalFile: (target: string | FakeFile) => unknown;
    fileName: string;
    sleep: (ms: number) => void;
    global: Record<string, unknown>;
    getenv: (name: string) => string | null;
    setenv: (name: string, value: string) => void;
  } = {
    __a8nFakeRuntime: true,
    global: options.engineGlobal ?? {},
    evalFile: (target: string | FakeFile): unknown => {
      const path = typeof target === "string" ? target : target.fsName;
      const included = readFileSync(path, "utf-8");
      const previous = dollar.fileName;
      dollar.fileName = path;
      includeDepth += 1;
      try {
        // Nested: evaluate against a copy of the globals, so its `var`s are
        // invisible to the caller's global object, as on a real host.
        const target = includeDepth > 1 ? isolatedContext() : context;
        return vm.runInContext(included, target, { filename: path });
      } finally {
        includeDepth -= 1;
        dollar.fileName = previous;
      }
    },
    fileName: scriptPath,
    // ExtendScript's blocking sleep. The host uses it between rename attempts;
    // a real one is instant here, which is fine — the retry *count* is what the
    // tests assert on, not the wall clock.
    sleep: (ms: number): void => {
      if (ms > 0) {
        // Atomics.wait is the only genuinely blocking sleep in Node, which is
        // what ExtendScript's `$.sleep` is.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      }
    },
    // ExtendScript answers null for an unset variable (observed on 26.5x89).
    getenv: (name: string): string | null => env.get(String(name)) ?? null,
    setenv: (name: string, value: string): void => {
      env.set(String(name), String(value));
    },
  };

  sandbox["$"] = dollar;
  // ExtendScript's `alert`: a modal dialog that blocks until it is closed.
  // The fake reports instead of blocking.
  sandbox["alert"] = (message: unknown): void => {
    options.onAlert?.(String(message));
  };
  sandbox["File"] = FakeFile;
  sandbox["Folder"] = FakeFolder;

  removeJson(context);
  installExtendScriptPrototype(context);
  if (options.foreignJson !== undefined) {
    sandbox["JSON"] = options.foreignJson;
  }

  try {
    const source = readFileSync(scriptPath, "utf-8");
    vm.runInContext(source, context, { filename: scriptPath });
    return { success: true, globals: sandbox };
  } catch (caught) {
    return {
      success: false,
      error: caught instanceof Error ? caught : new Error(String(caught)),
      globals: sandbox,
    };
  }
}
