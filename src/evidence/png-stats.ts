/**
 * PNG pixel statistics for capture-quality checks (#509,
 * …, decisions.md §2.5).
 *
 * `screenshotLooksReal` used to prove only "a non-empty file exists" —
 * a black frame, a solid-colour card or an offscreen-parked window all
 * pass that bar while carrying zero evidence. This module decodes the
 * PNG and measures what the pixels actually say:
 *
 *   - `blank`   — effectively all near-black (a dead/occluded capture)
 *   - `solid`   — one colour covers ~everything (a flat card, not a UI)
 *   - `real`    — enough luminance variance and colour diversity to be
 *                 a rendered surface
 *   - `unreadable` — not a PNG this decoder supports (interlaced,
 *                 non-8-bit, unusual colour type). Honest, never guessed.
 *
 * Scope: 8-bit, non-interlaced PNG, colour types 0/2/4/6 — what
 * `screencapture` and the fake encoder actually emit. Anything else is
 * `unreadable` rather than approximated.
 */

import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

export type CaptureVerdict = "real" | "blank" | "solid" | "unreadable";

export type CaptureStats = {
  readonly verdict: CaptureVerdict;
  readonly width: number;
  readonly height: number;
  /** Mean luminance 0–255 over sampled pixels. */
  readonly meanLuma: number;
  /** Fraction of sampled pixels darker than 16/255. */
  readonly blackFraction: number;
  /**
   * Distinct quantised colours seen (RGB buckets of 32 levels), capped —
   * a lower bound on diversity, not an exact count.
   */
  readonly distinctColours: number;
  /** Human-readable reason, always present. */
  readonly reason: string;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Bytes per pixel for the supported (8-bit) colour types. */
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** Fraction of pixels that must be near-black to call a capture blank. */
const BLANK_BLACK_FRACTION = 0.98;
/** Mean luma below this also counts as blank even if not pure black. */
const BLANK_MEAN_LUMA = 8;
/** A single colour covering this fraction makes the capture `solid`. */
const SOLID_COLOUR_FRACTION = 0.995;
/** Sample stride: stats over ~64k pixels max keeps this cheap. */
const MAX_SAMPLES = 65_536;

type Decoded = {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  /** RGBA-ish samples, `width*height*channels` bytes. */
  readonly pixels: Buffer;
};

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode a supported PNG to raw samples, or null when unsupported. */
function decodePng(buffer: Buffer): Decoded | null {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 1;
  const idat: Buffer[] = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] as number;
      colourType = data[9] as number;
      interlace = data[12] as number;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const channels = CHANNELS[colourType];
  if (
    width <= 0 ||
    height <= 0 ||
    bitDepth !== 8 ||
    channels === undefined ||
    interlace !== 0 ||
    idat.length === 0
  ) {
    return null;
  }
  const bpp = channels;
  const stride = width * bpp;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  if (raw.length < height * (stride + 1)) {
    return null;
  }
  // Unfilter scanlines in place into `pixels`.
  const pixels = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart] as number;
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const rawByte = row[x] as number;
      const a = x >= bpp ? (out[x - bpp] as number) : 0;
      const b = prev[x] as number;
      const c = x >= bpp ? (prev[x - bpp] as number) : 0;
      let value: number;
      switch (filter) {
        case 0: value = rawByte; break;
        case 1: value = rawByte + a; break;
        case 2: value = rawByte + b; break;
        case 3: value = rawByte + ((a + b) >> 1); break;
        case 4: value = rawByte + paeth(a, b, c); break;
        default: return null;
      }
      out[x] = value & 0xff;
    }
    prev = Buffer.from(out);
  }
  return { width, height, channels, pixels };
}

/**
 * RGB of one pixel, honouring the channel layout: types 0/4 are
 * greyscale (grey, optionally +alpha), 2/6 are truecolour (+alpha).
 */
function rgbAt(
  pixels: Buffer,
  index: number,
  channels: number,
): readonly [number, number, number] {
  if (channels <= 2) {
    const grey = pixels[index] as number;
    return [grey, grey, grey];
  }
  return [
    pixels[index] as number,
    pixels[index + 1] as number,
    pixels[index + 2] as number,
  ];
}

function lumaOf(r: number, g: number, b: number): number {
  return Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
}

/**
 * Measure a PNG capture. Never throws: an unreadable or absent file is
 * a verdict, not an exception — callers record it as evidence.
 */
export function captureStats(path: string): CaptureStats {
  let buffer: Buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    return {
      verdict: "unreadable",
      width: 0,
      height: 0,
      meanLuma: 0,
      blackFraction: 0,
      distinctColours: 0,
      reason: "capture file could not be read",
    };
  }
  const decoded = decodePng(buffer);
  if (decoded === null) {
    return {
      verdict: "unreadable",
      width: 0,
      height: 0,
      meanLuma: 0,
      blackFraction: 0,
      distinctColours: 0,
      reason: "not a supported PNG (needs 8-bit, non-interlaced, colour type 0/2/4/6)",
    };
  }
  const { width, height, channels, pixels } = decoded;
  const total = width * height;
  const step = Math.max(1, Math.floor(total / MAX_SAMPLES));
  let lumaSum = 0;
  let black = 0;
  let samples = 0;
  const colourBuckets = new Set<number>();
  let dominantCount = 0;
  const bucketCounts = new Map<number, number>();
  for (let i = 0; i < total; i += step) {
    const px = i * channels;
    const [r, g, b] = rgbAt(pixels, px, channels);
    const luma = lumaOf(r, g, b);
    lumaSum += luma;
    if (luma < 16) {
      black += 1;
    }
    // Quantise to 32-level RGB buckets; alpha ignored (captures are opaque).
    const bucket = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    colourBuckets.add(bucket);
    const count = (bucketCounts.get(bucket) ?? 0) + 1;
    bucketCounts.set(bucket, count);
    if (count > dominantCount) {
      dominantCount = count;
    }
    samples += 1;
  }
  const meanLuma = samples === 0 ? 0 : lumaSum / samples;
  const blackFraction = samples === 0 ? 0 : black / samples;
  const dominantFraction = samples === 0 ? 0 : dominantCount / samples;

  let verdict: CaptureVerdict;
  let reason: string;
  if (blackFraction >= BLANK_BLACK_FRACTION || meanLuma <= BLANK_MEAN_LUMA) {
    verdict = "blank";
    reason = `capture is effectively black (mean luma ${meanLuma.toFixed(1)}, ${(blackFraction * 100).toFixed(1)}% near-black)`;
  } else if (dominantFraction >= SOLID_COLOUR_FRACTION) {
    verdict = "solid";
    reason = `capture is a single flat colour (${(dominantFraction * 100).toFixed(1)}% one bucket)`;
  } else {
    verdict = "real";
    reason = `${width}x${height}, mean luma ${meanLuma.toFixed(1)}, ${colourBuckets.size} colour buckets`;
  }
  return {
    verdict,
    width,
    height,
    meanLuma: Math.round(meanLuma * 10) / 10,
    blackFraction: Math.round(blackFraction * 1000) / 1000,
    distinctColours: colourBuckets.size,
    reason,
  };
}
