/**
 * WindowServer-level window census for macOS.
 *
 * Why this exists: the Accessibility API (`System Events` → `windows of
 * process`) is the primary observation channel for GUI recovery, but it is
 * not authoritative. A process can be alive, own real windows in the
 * WindowServer, and still answer AX with an empty tree — observed on a real
 * host 2026-11-15: After Effects 26.5.3 (pid-owned, state S, 0% CPU) owned
 * six WindowServer windows including a 525x377 dialog while
 * `count of windows` and `count of UI elements` both returned 0. A crash
 * repair dialog was on screen while every AX-based check reported "no
 * windows".
 *
 * The census asks the WindowServer directly (CGWindowListCopyWindowInfo via
 * CoreGraphics/COREFoundation ctypes) which windows exist and who owns
 * them. It sees windows on every Space, not only the on-screen one, which
 * is exactly what residue detection needs: a dialog parked on another
 * desktop is still a dialog.
 *
 * The probe is read-only and session-scoped by the caller (it runs through
 * `runInSession`, like screencapture). It needs a real Python 3 with
 * ctypes — the Command Line Tools interpreter. When that is absent the
 * census reports `available: false` rather than guessing; consumers must
 * treat that as degraded observation, never as "no windows".
 */

import { execFileSync } from "node:child_process";
import { errorMessage } from "../../../errors.js";

/** Real Python 3 shipped with the Xcode Command Line Tools — never the
 *  /usr/bin/python3 stub, which can raise an installer dialog when the CLT
 *  is missing. */
export const WINDOW_CENSUS_PYTHON =
  "/Library/Developer/CommandLineTools/usr/bin/python3";

export type WindowServerWindow = {
  readonly pid: number;
  readonly owner: string;
  readonly layer: number;
  /** 1 when the window is on the currently visible Space(s), else 0. */
  readonly onScreen: boolean;
  readonly name: string;
  /**
   * The WindowServer window number (CGWindowID), when the census row
   * carried one. Stable for the window's lifetime and the handle
   * `screencapture -l` and `CGWindowListCreateImage` address — it is how
   * a floating panel is captured without leaking the rest of the screen
   * (#343). `null` when the field was absent or unparsable.
   */
  readonly windowNumber?: number | null;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
};

export type WindowCensus =
  | { readonly available: true; readonly windows: readonly WindowServerWindow[] }
  | { readonly available: false; readonly reason: string };

/**
 * The probe itself. One pipe-delimited line per window:
 *   pid|owner|layer|onscreen|name|x|y|width|height|windowNumber
 * The window number is appended last so older parsers that read the first
 * nine fields keep working; it is what `screencapture -l` addresses.
 * `optionAll` (0) is used so windows on other Spaces and minimized windows
 * are included — residue is residue wherever it is parked.
 */
export const WINDOW_CENSUS_SCRIPT = String.raw`
import ctypes
cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cg.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
cf.CFArrayGetCount.restype = ctypes.c_long
cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
cf.CFDictionaryGetValue.restype = ctypes.c_void_p
cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
cf.CFStringGetCString.restype = ctypes.c_bool
cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
cf.CFNumberGetValue.restype = ctypes.c_bool
cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
cf.CFRelease.argtypes = [ctypes.c_void_p]
def cfstr(s):
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    return cf.CFStringCreateWithCString(None, s.encode(), 0x08000100)
def gs(d, k):
    kk = cfstr(k); v = cf.CFDictionaryGetValue(d, kk); cf.CFRelease(kk)
    if not v: return None
    b = ctypes.create_string_buffer(4096)
    if not cf.CFStringGetCString(v, b, 4096, 0x08000100): return ""
    return b.value.decode("utf-8", "replace")
def gn(d, k):
    kk = cfstr(k); v = cf.CFDictionaryGetValue(d, kk); cf.CFRelease(kk)
    if not v: return None
    o = ctypes.c_double()
    return o.value if cf.CFNumberGetValue(v, 13, ctypes.byref(o)) else None
def gni(d, k):
    kk = cfstr(k); v = cf.CFDictionaryGetValue(d, kk); cf.CFRelease(kk)
    if not v: return None
    # kCFNumberIntType (9) writes a C int — the buffer must be c_int, not c_long.
    o = ctypes.c_int()
    return o.value if cf.CFNumberGetValue(v, 9, ctypes.byref(o)) else None
def clean(s):
    return (s or "").replace("|", " ").replace("\n", " ").replace("\r", " ")
arr = cg.CGWindowListCopyWindowInfo(0, 0)
n = cf.CFArrayGetCount(arr)
for i in range(n):
    w = cf.CFArrayGetValueAtIndex(arr, i)
    pid = gn(w, "kCGWindowOwnerPID")
    layer = gn(w, "kCGWindowLayer")
    ons = gn(w, "kCGWindowIsOnscreen")
    wnum = gni(w, "kCGWindowNumber")
    kb = cfstr("kCGWindowBounds"); bd = cf.CFDictionaryGetValue(w, kb); cf.CFRelease(kb)
    vals = {}
    if bd:
        for kk in ("X", "Y", "Width", "Height"):
            k2 = cfstr(kk); v2 = cf.CFDictionaryGetValue(bd, k2); cf.CFRelease(k2)
            if v2:
                o = ctypes.c_double()
                if cf.CFNumberGetValue(v2, 13, ctypes.byref(o)): vals[kk] = o.value
    print("%s|%s|%s|%s|%s|%s|%s|%s|%s|%s" % (
        int(pid) if pid is not None else -1,
        clean(gs(w, "kCGWindowOwnerName") or "?"),
        int(layer) if layer is not None else -2147483648,
        1 if ons == 1.0 else 0,
        clean(gs(w, "kCGWindowName") or ""),
        vals.get("X", ""), vals.get("Y", ""), vals.get("Width", ""), vals.get("Height", ""),
        int(wnum) if wnum is not None else "",
    ))
cf.CFRelease(arr)
`;

/** Parse the census listing. Unknown/malformed lines are skipped. */
export function parseWindowCensus(text: string): WindowServerWindow[] {
  const windows: WindowServerWindow[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const p = trimmed.split("|");
    // Nine fields is the legacy shape; the tenth (window number) is
    // optional so older listings still parse.
    if (p.length < 9) continue;
    const pid = Number(p[0]);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const num = (s: string | undefined): number | null => {
      if (s === undefined || s === "") return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const x = num(p[5]); const y = num(p[6]);
    const w = num(p[7]); const h = num(p[8]);
    windows.push({
      pid,
      owner: p[1] ?? "?",
      layer: num(p[2]) ?? 0,
      onScreen: p[3] === "1",
      name: p[4] ?? "",
      windowNumber: p.length > 9 ? num(p[9]) : null,
      bounds: x !== null && y !== null && w !== null && h !== null
        ? { x, y, width: w, height: h }
        : null,
    });
  }
  return windows;
}

/** Windows the WindowServer attributes to `pid`, across all Spaces. */
export function censusForPid(census: WindowCensus, pid: number): {
  readonly windowCount: number;
  readonly onScreenCount: number;
} {
  if (!census.available) return { windowCount: 0, onScreenCount: 0 };
  const mine = census.windows.filter((w) => w.pid === pid);
  return {
    windowCount: mine.length,
    onScreenCount: mine.filter((w) => w.onScreen).length,
  };
}

/**
 * Bounds-overlap occlusion estimate for one census row (#509).
 *
 * `CGWindowListCopyWindowInfo` returns windows front-to-back, so every
 * row before `target`'s position is stacked above it. A row that is
 * `onScreen` and whose bounds intersect the target's bounds is a
 * *candidate* occluder:
 *
 *   - `"full"`    — one on-screen row above covers ~all of the target
 *                   bounds (≥95% intersection over target area). Only a
 *                   single occluder is required; union coverage across
 *                   several partial occluders is NOT computed, so this
 *                   can under-report, never over-report.
 *   - `"partial"` — at least one on-screen row above intersects, but
 *                   none covers ~all.
 *   - `"none"`    — no on-screen row above intersects the bounds.
 *   - `"unknown"` — the census cannot place the target (row absent,
 *                   bounds unreadable, or the target itself is not
 *                   on-screen — a parked window has no visible occlusion
 *                   to report).
 *
 * This is a geometry estimate, not pixel proof: transparent regions,
 * rounded window shapes and same-bounds siblings are not modelled. It
 * answers "could something be covering this surface" for capture and
 * resolver honesty — it never claims the pixels were checked.
 */
export type CensusOcclusion = "none" | "partial" | "full" | "unknown";

type CensusBounds = NonNullable<WindowServerWindow["bounds"]>;

function intersectionArea(a: CensusBounds, b: CensusBounds): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Fraction of `target` area a single covering row must reach for "full". */
const OCCLUSION_FULL_COVERAGE = 0.95;

/**
 * Estimate what covers `target` in the census z-order. `region` may
 * narrow the measured area (a docked pane inside its parent window);
 * it defaults to the target row's own bounds. `anchorIndex` overrides
 * the row lookup when the caller already knows the target's census
 * position (e.g. a `windowNumber` match that is not the same object).
 */
export function censusWindowOcclusion(
  rows: readonly WindowServerWindow[],
  target: WindowServerWindow,
  region?: CensusBounds,
  anchorIndex?: number,
): CensusOcclusion {
  const bounds = region ?? target.bounds;
  if (bounds === null || !(bounds.width > 0) || !(bounds.height > 0)) {
    return "unknown";
  }
  if (target.onScreen !== true) {
    return "unknown";
  }
  let index = anchorIndex ?? rows.indexOf(target);
  if (index < 0 && (target.windowNumber !== null && target.windowNumber !== undefined)) {
    index = rows.findIndex((row) => row.windowNumber === target.windowNumber);
  }
  if (index < 0) {
    return "unknown";
  }
  const area = bounds.width * bounds.height;
  let intersects = false;
  for (let i = 0; i < index; i += 1) {
    const above = rows[i];
    if (above === undefined || !above.onScreen || above.bounds === null) {
      continue;
    }
    const covered = intersectionArea(above.bounds, bounds);
    if (covered <= 0) continue;
    intersects = true;
    if (covered / area >= OCCLUSION_FULL_COVERAGE) {
      return "full";
    }
  }
  return intersects ? "partial" : "none";
}

/**
 * The z-order answer at a global point: CGWindowListCopy WindowInfo
 * reports front-to-back, so the FIRST on-screen app window (layer >= 0)
 * whose bounds contain the point is the topmost — the #411 `topmostAt`
 * gate shared by drag-drop and the timeline mouse vehicle (#603).
 */
export function topmostWindowAtPoint(
  rows: readonly WindowServerWindow[],
  point: { readonly x: number; readonly y: number },
): WindowServerWindow | null {
  for (const w of rows) {
    if (!w.onScreen || w.layer < 0 || w.bounds === null) continue;
    const b = w.bounds;
    if (
      point.x >= b.x &&
      point.x <= b.x + b.width &&
      point.y >= b.y &&
      point.y <= b.y + b.height
    ) {
      return w;
    }
  }
  return null;
}

export type CensusRunner = (program: string, args: readonly string[]) => string;

/**
 * Run the census. `run` is the session-scoped exec seam — production passes
 * a `runInSession`-bound function; tests pass a stub. Any failure (missing
 * interpreter, non-zero exit, unparseable output) is `available: false`,
 * which callers must treat as degraded observation.
 */
export function windowServerCensus(
  run: CensusRunner,
  options: { pythonPath?: string } = {},
): WindowCensus {
  const python = options.pythonPath ?? WINDOW_CENSUS_PYTHON;
  let stdout: string;
  try {
    stdout = run(python, ["-c", WINDOW_CENSUS_SCRIPT]);
  } catch (error) {
    return {
      available: false,
      reason: `window census could not run (${python}): ${errorMessage(error)}`,
    };
  }
  try {
    return { available: true, windows: parseWindowCensus(stdout) };
  } catch (error) {
    return {
      available: false,
      reason: `window census output was not parseable: ${errorMessage(error)}`,
    };
  }
}

/** execFileSync-shaped runner for callers that want the default. */
export function execFileCensusRunner(timeoutMs = 30_000): CensusRunner {
  return (program, args) =>
    execFileSync(program, [...args], { encoding: "utf-8", timeout: timeoutMs });
}
