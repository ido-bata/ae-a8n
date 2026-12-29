/**
 * Storage-shortfall diagnosis (#696, parent #693).
 *
 * When a session write fails with ENOSPC or EDQUOT the raw fs error names
 * the path but not the volume's remaining space, and a caller cannot tell
 * "disk full" from a transient fs fault — the difference decides whether
 * a retry can ever help. This module turns those two errno codes into a
 * typed `StorageShortfallError` that carries the failing path and the
 * free bytes on the volume (when the volume can be stat'd), so the
 * report says what is needed and where, instead of repeating a launch or
 * retry that cannot succeed.
 *
 * It never deletes caches, never changes settings, and never guesses a
 * "required" amount: `freeBytes` is measured, and `null` means the
 * volume could not be stat'd — reported honestly, not invented.
 */

import { statfsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Errno codes that mean "the volume cannot take this write". */
const STORAGE_SHORTFALL_CODES = new Set(["ENOSPC", "EDQUOT"]);

export type StorageShortfall = {
  /** The errno code that fired: "ENOSPC" or "EDQUOT". */
  readonly code: string;
  /** The path the failing write targeted. */
  readonly path: string;
  /**
   * Free bytes available to an unprivileged writer on the volume holding
   * `path`, or null when no existing ancestor could be stat'd. Measured,
   * never estimated.
   */
  readonly freeBytes: number | null;
};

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
    const free =
      shortfall.freeBytes === null
        ? "free space could not be measured"
        : `${shortfall.freeBytes} bytes free on the volume`;
    super(
      `insufficient storage (${shortfall.code}) writing ${shortfall.path}: ` +
        `${free}. Free space or choose a different volume; ae-a8n does not ` +
        `delete caches or change settings. Retrying without more space ` +
        `cannot succeed.`,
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
 * may not exist.
 */
export function storageShortfall(error: unknown, path: string): StorageShortfall | null {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code !== "string" || !STORAGE_SHORTFALL_CODES.has(code)) {
    return null;
  }
  let probe = resolve(path);
  for (;;) {
    try {
      statSync(probe);
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) {
        probe = "";
        break;
      }
      probe = parent;
    }
  }
  let freeBytes: number | null = null;
  if (probe !== "") {
    try {
      const stats = statfsSync(probe);
      freeBytes = stats.bavail * stats.bsize;
    } catch {
      freeBytes = null;
    }
  }
  return { code, path, freeBytes };
}

/**
 * Runs `write` and converts a storage-exhaustion failure into
 * `StorageShortfallError`. Any other error propagates unchanged.
 */
export function writeOrStorageError<T>(path: string, write: () => T): T {
  try {
    return write();
  } catch (error) {
    const shortfall = storageShortfall(error, path);
    if (shortfall === null) {
      throw error;
    }
    throw new StorageShortfallError(shortfall, error);
  }
}

/**
 * The async counterpart of `writeOrStorageError` for `fs/promises`
 * writes: same conversion, same contract — only ENOSPC/EDQUOT become
 * `StorageShortfallError`, everything else propagates unchanged.
 */
export async function writeOrStorageErrorAsync<T>(
  path: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const shortfall = storageShortfall(error, path);
    if (shortfall === null) {
      throw error;
    }
    throw new StorageShortfallError(shortfall, error);
  }
}
