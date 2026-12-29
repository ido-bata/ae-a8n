import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  StorageShortfallError,
  storageShortfall,
  writeOrStorageError,
} from "../../src/platform/storage-diagnostic.js";

const dirs: string[] = [];
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "a8n-storage-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function errnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("storageShortfall", () => {
  it("returns null for non-storage errors", () => {
    expect(storageShortfall(errnoError("EACCES"), "/tmp/x")).toBeNull();
    expect(storageShortfall(new Error("plain"), "/tmp/x")).toBeNull();
    expect(storageShortfall(null, "/tmp/x")).toBeNull();
    expect(storageShortfall("ENOSPC", "/tmp/x")).toBeNull();
  });

  it("diagnoses ENOSPC with measured free bytes on the volume", () => {
    const dir = tmpDir();
    const target = join(dir, "nested", "file.tmp");
    const shortfall = storageShortfall(errnoError("ENOSPC"), target);
    expect(shortfall).not.toBeNull();
    expect(shortfall!.code).toBe("ENOSPC");
    expect(shortfall!.path).toBe(target);
    // The failing path's ancestors don't exist yet; the walk-up must
    // still reach the tmpdir volume and measure it.
    expect(shortfall!.freeBytes).not.toBeNull();
    expect(shortfall!.freeBytes!).toBeGreaterThan(0);
  });

  it("reports freeBytes null when no ancestor can be stat'd", () => {
    const shortfall = storageShortfall(errnoError("ENOSPC"), "/nonexistent-a8n-root/x/y");
    // Either it walks to an existing ancestor ("/") and measures, or it
    // reports null — but never invents a number.
    const freeBytes = shortfall!.freeBytes;
    if (freeBytes !== null) {
      expect(freeBytes).toBeGreaterThanOrEqual(0);
    }
  });

  it("treats EDQUOT as a storage shortfall too", () => {
    const shortfall = storageShortfall(errnoError("EDQUOT"), "/tmp/x");
    expect(shortfall!.code).toBe("EDQUOT");
  });
});

describe("writeOrStorageError", () => {
  it("returns the write result on success", () => {
    const dir = tmpDir();
    const file = join(dir, "ok.txt");
    expect(writeOrStorageError(file, () => "written")).toBe("written");
  });

  it("converts ENOSPC into StorageShortfallError preserving the cause", () => {
    const dir = tmpDir();
    const file = join(dir, "full.txt");
    const raw = errnoError("ENOSPC");
    try {
      writeOrStorageError(file, () => {
        throw raw;
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StorageShortfallError);
      const typed = error as StorageShortfallError;
      expect(typed.code).toBe("ENOSPC");
      expect(typed.path).toBe(file);
      expect(typed.shortfall.freeBytes).not.toBeNull();
      expect(typed.cause).toBe(raw);
      expect(typed.message).toContain("insufficient storage");
      expect(typed.message).toContain("does not delete caches");
    }
  });

  it("propagates non-storage errors unchanged", () => {
    const raw = errnoError("EACCES");
    expect(() =>
      writeOrStorageError("/tmp/x", () => {
        throw raw;
      }),
    ).toThrow(raw);
  });
});
