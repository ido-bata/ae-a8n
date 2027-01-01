/**
 * Storage-shortfall diagnosis (#696, parent #693).
 *
 * When a session write fails with ENOSPC or EDQUOT the raw fs error names
 * the path but not the volume's remaining space, and a caller cannot tell
 * "disk full" from a transient fs fault — the difference decides whether
 * a retry can ever help. This module turns those two errno codes into a
 * typed `StorageShortfallError` that carries the failing path, the free
 * bytes on the volume (when the volume can be stat'd), and — when the
 * caller knows it — the payload byte count, so the report distinguishes
 * "this write needs N bytes" from "the volume has M bytes free" instead
 * of repeating a launch or retry that cannot succeed.
 *
 * It never deletes caches, never changes settings, and never guesses a
 * "required" amount: `freeBytes` and `writeBytes` are measured or
 * reported by the caller, and `null` means unknown — reported honestly,
 * not invented.
 *
 * The sync diagnostic (`storageShortfall`) stats the nearest existing
 * ancestor with `statSync`/`statfsSync`: local-volume syscalls that
 * cannot be preempted, which is acceptable on the local session volumes
 * this driver writes to. The async variant (`storageShortfallAsync`)
 * uses `fs/promises` and races the measurement against a bounded budget,
 * so a wedged filesystem can never stretch an operation's error path
 * past `STORAGE_DIAGNOSTIC_BUDGET_MS` — indeterminable means
 * `freeBytes: null` and a finite response, never a hang.
 */

import { statfsSync, statSync } from "node:fs";
import { statfs, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** Errno codes that mean "the volume cannot take this write". */
const STORAGE_SHORTFALL_CODES = new Set(["ENOSPC", "EDQUOT"]);

/**
 * Upper bound on the async capacity measurement. The diagnostic runs on
 * an already-failed write's error path; it must stay cheap enough that
 * reporting the shortfall never becomes the reason an operation misses
 * its deadline. 250ms is orders above a local `statfs` and far below any
 * operation budget.
 */
export const STORAGE_DIAGNOSTIC_BUDGET_MS = 250;

export type StorageShortfall = {
  /** The errno code that fired: "ENOSPC" or "EDQUOT". */
  readonly code: string;
  /** The path the failing write targeted. */
  readonly path: string;
  /**
   * Free bytes available to an unprivileged writer on the volume holding
   * `path`, or null when no existing ancestor could be stat'd within the
   * diagnostic budget. Measured, never estimated.
   */
  readonly freeBytes: number | null;
  /**
   * Byte count of the payload the failing write was asked to store, when
   * the caller knew it — distinguished from `freeBytes` because payload
   * size is not required free space (filesystem metadata and journal
   * overhead are not accounted). Null means the payload size is unknown.
   */
  readonly writeBytes: number | null;
};

function isStorageShortfallCode(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && STORAGE_SHORTFALL_CODES.has(code) ? code : null;
}

/** Nearest existing ancestor of `path`, or "" when none exists. */
function existingAncestor(path: string): string {
  let probe = resolve(path);
  for (;;) {
    try {
      statSync(probe);
      return probe;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) {
        return "";
      }
      probe = parent;
    }
  }
}

/** Async counterpart of {@link existingAncestor}; never rejects. */
async function existingAncestorAsync(path: string): Promise<string> {
  let probe = resolve(path);
  for (;;) {
    try {
      await stat(probe);
      return probe;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) {
        return "";
      }
      probe = parent;
    }
  }
}

/** Free bytes on the volume holding `probe`, or null. Never rejects. */
async function freeBytesOn(probe: string): Promise<number | null> {
  if (probe === "") {
    return null;
  }
  try {
    const stats = await statfs(probe);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/**
 * The typed failure a storage-boundary caller throws instead of the raw
 * fs error. `shortfall` is the structured diagnosis; `cause` keeps the
 * original error so errno-level handling still works.
 */
export class StorageShortfallError extends Error {
  readonly code: string;
  readonly path: string;
  readonly shortfall: StorageShortfall;

  constructor(shortfall: StorageShortfall, cause: unknown) {
    const payload =
      shortfall.writeBytes === null
        ? "write payload size unknown"
        : `write payload is ${shortfall.writeBytes} bytes`;
    const free =
      shortfall.freeBytes === null
        ? "free space could not be measured"
        : `${shortfall.freeBytes} bytes free on the volume`;
    super(
      `insufficient storage (${shortfall.code}) writing ${shortfall.path}: ` +
        `${payload}; ${free}. Free space or choose a different volume; ` +
        `ae-a8n does not delete caches or change settings. Retrying ` +
        `without more space cannot succeed.`,
      { cause },
    );
    this.name = "StorageShortfallError";
    this.code = shortfall.code;
    this.path = shortfall.path;
    this.shortfall = shortfall;
  }
}

/**
 * Returns the structured shortfall when `error` is a storage-exhaustion
 * fs error, else null. `path` is the write target; the volume is found
 * by walking up to the nearest existing ancestor because the failing
 * path itself (a `.tmp` file mid-rename, a not-yet-created directory)
 * may not exist. `writeBytes` is the payload size when the caller knows
 * it, else null — it is reported separately from `freeBytes`, never
 * conflated with a "required" amount.
 */
export function storageShortfall(
  error: unknown,
  path: string,
  writeBytes: number | null = null,
): StorageShortfall | null {
  const code = isStorageShortfallCode(error);
  if (code === null) {
    return null;
  }
  const probe = existingAncestor(path);
  let freeBytes: number | null = null;
  if (probe !== "") {
    try {
      const stats = statfsSync(probe);
      freeBytes = stats.bavail * stats.bsize;
    } catch {
      freeBytes = null;
    }
  }
  return { code, path, freeBytes, writeBytes };
}

/**
 * Async counterpart of {@link storageShortfall}: same diagnosis, but the
 * ancestor walk and `statfs` run on `fs/promises` and the whole
 * measurement races a {@link STORAGE_DIAGNOSTIC_BUDGET_MS} budget, so a
 * filesystem that never answers yields `freeBytes: null` instead of
 * holding the caller's error path open. Never rejects.
 */
export async function storageShortfallAsync(
  error: unknown,
  path: string,
  writeBytes: number | null = null,
): Promise<StorageShortfall | null> {
  const code = isStorageShortfallCode(error);
  if (code === null) {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const measured = await Promise.race([
    (async () => {
      const probe = await existingAncestorAsync(path);
      return freeBytesOn(probe);
    })(),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), STORAGE_DIAGNOSTIC_BUDGET_MS);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
  return { code, path, freeBytes: measured, writeBytes };
}

/**
 * Runs `write` and converts a storage-exhaustion failure into
 * `StorageShortfallError`. Any other error propagates unchanged.
 * `writeBytes` is the payload size when known (see
 * {@link StorageShortfall.writeBytes}).
 */
export function writeOrStorageError<T>(
  path: string,
  write: () => T,
  writeBytes: number | null = null,
): T {
  try {
    return write();
  } catch (error) {
    const shortfall = storageShortfall(error, path, writeBytes);
    if (shortfall === null) {
      throw error;
    }
    throw new StorageShortfallError(shortfall, error);
  }
}

/**
 * The async counterpart of `writeOrStorageError` for `fs/promises`
 * writes: same conversion, same contract — only ENOSPC/EDQUOT become
 * `StorageShortfallError`, everything else propagates unchanged, and the
 * capacity measurement is async and budget-bounded.
 */
export async function writeOrStorageErrorAsync<T>(
  path: string,
  write: () => Promise<T>,
  writeBytes: number | null = null,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const shortfall = await storageShortfallAsync(error, path, writeBytes);
    if (shortfall === null) {
      throw error;
    }
    throw new StorageShortfallError(shortfall, error);
  }
}
