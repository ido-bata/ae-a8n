/**
 * Capture pixel statistics (#509): a non-empty PNG is not evidence —
 * black frames and flat cards must be named, and unsupported formats
 * must be `unreadable`, never guessed.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { captureStats } from "../../../src/evidence/png-stats.js";
import { screenshotLooksReal } from "../../../src/driver/recover/gui-recovery.js";
import { encodePng } from "../../../src/testing/fake-ae/png.js";

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "a8n-pngstats-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop() as string, { recursive: true, force: true });
  }
});

function writePng(name: string, width: number, height: number, pixel: (x: number, y: number) => readonly [number, number, number]): string {
  const path = join(tmp(), name);
  writeFileSync(path, encodePng(width, height, pixel));
  return path;
}

describe("captureStats (#509)", () => {
  it("passes a rendered surface as real", () => {
    const path = writePng("real.png", 64, 64, (x, y) => [
      (x * 4) % 256,
      (y * 4) % 256,
      ((x + y) * 2) % 256,
    ]);
    const stats = captureStats(path);
    expect(stats.verdict).toBe("real");
    expect(stats.width).toBe(64);
    expect(stats.distinctColours).toBeGreaterThan(4);
  });

  it("names an all-black capture blank", () => {
    const path = writePng("black.png", 32, 32, () => [0, 0, 0]);
    const stats = captureStats(path);
    expect(stats.verdict).toBe("blank");
    expect(stats.blackFraction).toBe(1);
  });

  it("names a single-colour capture solid", () => {
    const path = writePng("solid.png", 32, 32, () => [200, 30, 30]);
    const stats = captureStats(path);
    expect(stats.verdict).toBe("solid");
  });

  it("reports unreadable for missing and non-PNG files", () => {
    expect(captureStats(join(tmp(), "absent.png")).verdict).toBe("unreadable");
    const junk = join(tmp(), "junk.png");
    writeFileSync(junk, "not a png at all");
    expect(captureStats(junk).verdict).toBe("unreadable");
  });
});

describe("screenshotLooksReal (#509)", () => {
  it("rejects a black capture that a size check would have passed", () => {
    const path = writePng("black2.png", 32, 32, () => [0, 0, 0]);
    expect(screenshotLooksReal(path)).toBe(false);
  });

  it("accepts a rendered capture", () => {
    const path = writePng("real2.png", 32, 32, (x) => [x * 8, 128, 64]);
    expect(screenshotLooksReal(path)).toBe(true);
  });
});
