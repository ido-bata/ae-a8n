/**
 * Dialog perception on macOS (#462, specs/dialog-perception.md).
 *
 * Two pure-ish stages over an already-honest `GuiAppState`:
 *
 *   1. `enumerateDialogSurfaces` — the AX∪census union: every pid-attributed
 *      AX window plus every `axUnaccountedCensusWindows` row (#451). Pure;
 *      no I/O, no judgement.
 *   2. `readDialogSurfaces` — one `DialogReading` per surface. AX surfaces
 *      read from the AX tree; census-only surfaces go through the pixel
 *      channel (`captureWindowById`) and then the bounded OCR runner.
 *      Async by contract: OCR is a killed-on-timeout subprocess and must
 *      never run inside the monitor tick or `MacGuiProbe.observe()`.
 *
 * Safety boundary (spec §4): this module captures pixels and extracts
 * text. It presses nothing, takes no lease, and its output is evidence —
 * never an input to `chooseAction`/`chooseRecoveryWindow`.
 */

import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import {
  isBlockingWindow,
  isPidAttributedWindow,
  type GuiAppState,
  type GuiWindowInfo,
} from "../../../driver/recover/gui-recovery.js";
import type { WindowServerWindow } from "./window-census.js";
import type {
  DialogButtonReading,
  DialogReadingsReport,
  DialogReading,
  DialogRect,
  DialogSurface,
  OcrSummary,
} from "../../dialog-reading.js";
import type { OcrRunner, OcrResult } from "./ocr.js";

/** Default cap on pixel reads per `readDialogSurfaces` call (spec §3). */
export const DEFAULT_MAX_PIXEL_READS = 8;
/** Body text is evidence, not a dump: cap what a reading carries inline. */
export const MAX_BODY_TEXT = 4_000;

function toRect(frame: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}): DialogRect {
  return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
}

function axButtons(window: GuiWindowInfo): DialogButtonReading[] {
  return window.buttons.map((button) => ({
    label: button.title === "" ? null : button.title,
    bounds:
      button.position !== null && button.size !== null
        ? {
            x: button.position.x,
            y: button.position.y,
            width: button.size.width,
            height: button.size.height,
          }
        : null,
    axRef: null,
  }));
}

function axSurface(
  state: GuiAppState,
  window: GuiWindowInfo,
  listingIndex: number,
): DialogSurface {
  return {
    surfaceId: `ax:${listingIndex}`,
    pid: state.pid,
    kind: "ax-window",
    title: window.title === "" ? null : window.title,
    role: window.role,
    subrole: window.subrole,
    texts: window.texts,
    buttons: axButtons(window),
    frame: (window.frame !== null && window.frame !== undefined) ? toRect(window.frame) : null,
    census: null,
    axAccounted: true,
  };
}

function censusSurface(
  state: GuiAppState,
  ws: WindowServerWindow,
  order: number,
): DialogSurface {
  return {
    surfaceId:
      (ws.windowNumber !== null && ws.windowNumber !== undefined) ? `census:${ws.windowNumber}` : `census:~${order}`,
    pid: state.pid,
    kind: "census-window",
    title: ws.name === "" ? null : ws.name,
    role: null,
    subrole: null,
    texts: [],
    buttons: [],
    frame: ws.bounds !== null ? toRect(ws.bounds) : null,
    census: {
      windowNumber: ws.windowNumber ?? null,
      onScreen: ws.onScreen,
      layer: ws.layer,
      name: ws.name,
      bounds: ws.bounds !== null ? toRect(ws.bounds) : null,
    },
    axAccounted: false,
  };
}

/**
 * The AX∪census union for one observed state (spec §1). AX surfaces keep
 * their raw listing index so `ax:<n>` correlates with the press path's
 * `windows of p` addressing — a correlation id here, never a press
 * handle. Census surfaces follow, on-screen first then parked, so a
 * bounded reader spends its budget where the screen actually shows
 * something.
 */
export function enumerateDialogSurfaces(state: GuiAppState): DialogSurface[] {
  const surfaces: DialogSurface[] = [];
  state.windows.forEach((window, index) => {
    if (isPidAttributedWindow(window)) {
      surfaces.push(axSurface(state, window, index + 1));
    }
  });
  const unaccounted = [...state.axUnaccountedCensusWindows].sort(
    (a, b) => Number(b.onScreen) - Number(a.onScreen),
  );
  unaccounted.forEach((ws, order) => {
    surfaces.push(censusSurface(state, ws, order + 1));
  });
  return surfaces;
}

function truncate(text: string): string {
  return text.length <= MAX_BODY_TEXT ? text : text.slice(0, MAX_BODY_TEXT);
}

/**
 * Button candidates from OCR word boxes (ADR-0010). Words are clustered
 * into lines by vertical overlap, each line becomes one candidate whose
 * bounds are mapped from OCR-image pixels into global display points via
 * the surface's census frame. Returns `[]` — never a guess — when the
 * runner produced no boxes, the surface has no frame to map through, or
 * the image/frame geometry is degenerate.
 */
export function pixelButtonCandidates(
  words: readonly { text: string; confidence: number; bounds: { x: number; y: number; width: number; height: number } }[],
  image: { width: number; height: number },
  frame: DialogRect,
): DialogButtonReading[] {
  if (image.width <= 0 || image.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return [];
  }
  const scaleX = frame.width / image.width;
  const scaleY = frame.height / image.height;
  const usable = words
    .filter((word) => word.text.trim() !== "" && word.confidence >= 0)
    .map((word) => ({
      text: word.text.trim(),
      top: word.bounds.y,
      bottom: word.bounds.y + word.bounds.height,
      left: word.bounds.x,
      right: word.bounds.x + word.bounds.width,
    }))
    .sort((a, b) => a.top - b.top || a.left - b.left);

  // Cluster into lines: a word joins the current line when its vertical
  // center falls inside the line's band (expanded by half a median word
  // height). Dialog buttons are single-line labels, so line granularity
  // is the honest unit — individual words would split "Don't Save".
  const lines: { words: typeof usable; top: number; bottom: number; left: number; right: number }[] = [];
  for (const word of usable) {
    const center = (word.top + word.bottom) / 2;
    const line = lines[lines.length - 1];
    if (line !== undefined) {
      const band = (line.bottom - line.top) * 0.75;
      const lineCenter = (line.top + line.bottom) / 2;
      if (Math.abs(center - lineCenter) <= band) {
        line.words.push(word);
        line.top = Math.min(line.top, word.top);
        line.bottom = Math.max(line.bottom, word.bottom);
        line.left = Math.min(line.left, word.left);
        line.right = Math.max(line.right, word.right);
        continue;
      }
    }
    lines.push({ words: [word], top: word.top, bottom: word.bottom, left: word.left, right: word.right });
  }

  return lines.slice(0, 24).map((line) => ({
    label: line.words.map((word) => word.text).join(" "),
    bounds: {
      x: frame.x + line.left * scaleX,
      y: frame.y + line.top * scaleY,
      width: (line.right - line.left) * scaleX,
      height: (line.bottom - line.top) * scaleY,
    },
    axRef: null,
  }));
}

/**
 * Pixel-channel button candidates for one surface (ADR-0010): present
 * only when the runner emitted word boxes, an image size, and the
 * surface carries a frame to map through. Everything else is `[]`.
 */
function pixelButtonsFor(result: OcrResult, surface: DialogSurface): DialogButtonReading[] {
  if (result.words === undefined || result.image === undefined) {
    return [];
  }
  const frame = surface.frame ?? surface.census?.bounds ?? null;
  if (frame === null) {
    return [];
  }
  return pixelButtonCandidates(result.words, result.image, frame);
}

function ocrSummary(result: OcrResult): OcrSummary {
  return {
    engine: result.engine,
    languages: result.languages,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    ok: result.ok,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  };
}

function axReading(
  state: GuiAppState,
  surface: DialogSurface,
  window: GuiWindowInfo,
): DialogReading {
  const hasContent =
    surface.texts.some((text) => text.trim().length > 0) ||
    surface.buttons.length > 0;
  return {
    pid: state.pid,
    surfaceId: surface.surfaceId,
    source: "ax",
    ...(surface.title === null ? {} : { title: surface.title }),
    ...(hasContent ? { bodyText: truncate(surface.texts.join("\n")) } : {}),
    buttons: surface.buttons,
    modality: isBlockingWindow(window) ? "modal" : "non-modal",
    confidence: hasContent ? "high" : "partial",
    ...(hasContent
      ? {}
      : { unreadableReason: "the AX tree listed the window but carried no text or buttons" }),
  };
}

export type DialogPerceptionDeps = {
  /**
   * Single-window capture (`screencapture -l`), session-scoped like
   * `MacGuiRecovery.captureWindowById`. Absent means census surfaces
   * cannot be pixel-read and record `unreadable` honestly.
   */
  readonly captureWindow?: (path: string, windowNumber: number) => string | Promise<string>;
  /** Bounded OCR runner (`createTesseractOcr`); absent means no OCR. */
  readonly ocr?: OcrRunner;
  /**
   * Prepares the OCR input image (#528): tesseract cost scales with
   * pixels, and a Retina capture of a large AE window runs ~10s, so the
   * default downsamples to a bounded size via `sips`. The full-resolution
   * capture stays the recorded evidence; only the OCR input is reduced.
   * Any failure returns the original path — OCR honesty is unchanged.
   */
  readonly prepareOcrImage?: (path: string) => Promise<string>;
  /** Directory the capture PNGs are written to (created by the caller). */
  readonly evidenceDir: string;
  /** Pixel reads per call before the rest defer (spec §3 budget). */
  readonly maxPixelReads?: number;
};

/** Longest edge kept for the OCR input; dialog text stays legible. */
export const OCR_IMAGE_MAX_EDGE = 1600;

const execFileAsync = promisify(execFile);

/**
 * Default `prepareOcrImage`: `sips -Z` resample into a sibling temp
 * file. `sips` is part of macOS, needs no permissions the capture did
 * not already need, and runs in ~100ms — three orders below the tesseract
 * time it saves on a full-size capture. A missing `sips`, a failed
 * resample, or a non-image input all degrade to the original path.
 */
async function downscaleOcrImage(path: string): Promise<string> {
  const out = join(tmpdir(), `ae-a8n-ocr-${randomUUID()}.png`);
  try {
    await execFileAsync("/usr/bin/sips", ["-Z", String(OCR_IMAGE_MAX_EDGE), "--out", out, path], {
      timeout: 15_000,
    });
    return out;
  } catch {
    rmSync(out, { force: true });
    return path;
  }
}

/**
 * One `DialogReading` per enumerated surface. AX surfaces never touch the
 * pixel channel — AX already carries their content. Census surfaces are
 * read on-screen first (the enumeration order already sorted them), each
 * bounded by the OCR timeout; surfaces past `maxPixelReads` and every
 * failure mode land as `unreadable` with the measured reason.
 */
export async function readDialogSurfaces(
  state: GuiAppState,
  deps: DialogPerceptionDeps,
): Promise<DialogReadingsReport> {
  const surfaces = enumerateDialogSurfaces(state);
  const axByIndex = new Map<number, GuiWindowInfo>();
  state.windows.forEach((window, index) => {
    if (isPidAttributedWindow(window)) {
      axByIndex.set(index + 1, window);
    }
  });
  const maxPixelReads = deps.maxPixelReads ?? DEFAULT_MAX_PIXEL_READS;
  let pixelReads = 0;

  // Readings stay in surface order. Census-only surfaces defer their
  // capture+OCR to a bounded-parallel second pass (#528): each surface
  // is an independent screencapture+tesseract pair, and running them
  // sequentially made `readings: true` cost ~1.7s per surface.
  const readings: (DialogReading | undefined)[] = new Array(surfaces.length);
  const pixelTasks: { index: number; surface: DialogSurface; windowNumber: number }[] = [];

  surfaces.forEach((surface, index) => {
    if (surface.kind === "ax-window") {
      const listingIndex = Number(surface.surfaceId.slice(3));
      const window = axByIndex.get(listingIndex);
      readings[index] =
        window === undefined
          ? {
              pid: state.pid,
              surfaceId: surface.surfaceId,
              source: "none",
              buttons: [],
              modality: "unknown",
              confidence: "unreadable",
              unreadableReason: "the AX window vanished between enumeration and reading",
            }
          : axReading(state, surface, window);
      return;
    }

    // Census-only surface: pixel channel, then bounded OCR.
    const windowNumber = surface.census?.windowNumber ?? null;
    if (windowNumber === null) {
      readings[index] = {
        pid: state.pid,
        surfaceId: surface.surfaceId,
        source: "none",
        buttons: [],
        modality: "unknown",
        confidence: "unreadable",
        unreadableReason: "the census row carries no window number to capture",
      };
      return;
    }
    if (deps.captureWindow === undefined || deps.ocr === undefined) {
      readings[index] = {
        pid: state.pid,
        surfaceId: surface.surfaceId,
        source: "none",
        buttons: [],
        modality: "unknown",
        confidence: "unreadable",
        unreadableReason:
          deps.captureWindow === undefined
            ? "no window-capture seam is configured for this observation"
            : "no OCR engine is configured for this observation",
      };
      return;
    }
    if (pixelReads >= maxPixelReads) {
      readings[index] = {
        pid: state.pid,
        surfaceId: surface.surfaceId,
        source: "none",
        buttons: [],
        modality: "unknown",
        confidence: "unreadable",
        unreadableReason: `deferred: the ${maxPixelReads}-surface pixel-read budget for this call is spent`,
      };
      return;
    }
    pixelReads += 1;
    pixelTasks.push({ index, surface, windowNumber });
  });

  // `pixelTasks` is only populated when both seams exist (the gate
  // above refuses earlier), but TypeScript cannot see that — narrow
  // once here rather than per call.
  const captureWindow = deps.captureWindow;
  const ocr = deps.ocr;
  if (captureWindow === undefined || ocr === undefined) {
    return {
      pid: state.pid,
      observedAt: new Date().toISOString(),
      surfaces,
      readings: readings as DialogReading[],
    };
  }
  const readPixels = async (task: {
    index: number;
    surface: DialogSurface;
    windowNumber: number;
  }): Promise<void> => {
    const { index, surface, windowNumber } = task;
    const capturePath = `${deps.evidenceDir}/dialog-${surface.surfaceId.replace(/[^A-Za-z0-9_-]/g, "_")}.png`;
    let capturedPath: string;
    try {
      capturedPath = await captureWindow(capturePath, windowNumber);
    } catch (error) {
      readings[index] = {
        pid: state.pid,
        surfaceId: surface.surfaceId,
        source: "none",
        buttons: [],
        modality: "unknown",
        confidence: "unreadable",
        unreadableReason: `window capture failed: ${error instanceof Error ? error.message : String(error)}`,
      };
      return;
    }

    const prepare = deps.prepareOcrImage ?? downscaleOcrImage;
    const ocrInput = await prepare(capturedPath);
    let result: OcrResult;
    try {
      result = await ocr(ocrInput);
    } finally {
      if (ocrInput !== capturedPath) {
        rmSync(ocrInput, { force: true });
      }
    }
    const summary = ocrSummary(result);
    const text = result.text?.trim() ?? "";
    if (!result.ok) {
      readings[index] = {
        pid: state.pid,
        surfaceId: surface.surfaceId,
        source: "pixels",
        buttons: [],
        modality: "unknown",
        confidence: "unreadable",
        unreadableReason: result.timedOut
          ? `OCR timed out: ${result.reason ?? "killed at the timeout"}`
          : `OCR failed: ${result.reason ?? "unknown engine error"}`,
        evidence: { capturePath: capturedPath, ocr: summary },
      };
      return;
    }
    if (text === "") {
      readings[index] = {
        pid: state.pid,
        surfaceId: surface.surfaceId,
        source: "pixels",
        buttons: [],
        modality: "unknown",
        confidence: "unreadable",
        unreadableReason: "OCR ran but the capture held no recognizable text (blank or fully transparent surface)",
        evidence: { capturePath: capturedPath, ocr: summary },
      };
      return;
    }
    readings[index] = {
      pid: state.pid,
      surfaceId: surface.surfaceId,
      source: "pixels",
      bodyText: truncate(text),
      buttons: pixelButtonsFor(result, surface),
      modality: "unknown",
      confidence: "partial",
      evidence: { capturePath: capturedPath, ocr: summary },
    };
  };

  // Bounded fan-out: captures and OCR are independent subprocesses, so
  // a small fixed width removes the serial ~1.7s-per-surface cost
  // without stampeding the host (#528).
  const PIXEL_READ_CONCURRENCY = 4;
  for (let i = 0; i < pixelTasks.length; i += PIXEL_READ_CONCURRENCY) {
    await Promise.all(pixelTasks.slice(i, i + PIXEL_READ_CONCURRENCY).map(readPixels));
  }

  return {
    pid: state.pid,
    observedAt: new Date().toISOString(),
    surfaces,
    readings: readings as DialogReading[],
  };
}
