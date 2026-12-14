/**
 * Dock-tree parser for After Effects workspace XML (#603, building on
 * the #362 reader).
 *
 * Schema status: the `TopLevelFrame-0` dock tree below was **verified on
 * a real host** — AE 2027 (preferences version `27.0`), Japanese locale,
 * 2026-12-02 — by parsing `ModifiedWorkspaces-J/UserWorkspace*.xml` and
 * cross-checking `UserName` against the Window > ワークスペース menu.
 * Other versions/locales may differ; consumers must treat parse output
 * as layout evidence, not identity.
 *
 * Documented structure (prop.map XML, same family as macOS plists):
 *
 *   TopLevelFrame-0
 *     Splitter { Orient, Place, Sub1, Sub2, Sub1Vis, Sub2Vis }
 *       SubN -> recursive node
 *     leaf -> Frame | FrameProxy { CurrTab, TabIDs[], Vis, ... }
 *
 * `Orient === true` splits left/right (x axis), `false` splits
 * top/bottom (y axis) — inferred from the resulting panel arrangement
 * on the verified host, not from Adobe documentation.
 * `Sub*Vis === false` marks a collapsed branch: the panels inside are
 * bound but unreachable. Observed consequence on the verified host —
 * the デフォルト workspace keeps the Render Queue + Timeline group
 * collapsed, which made timeline GUI input impossible until the
 * workspace was switched to すべてのパネル.
 *
 * Read-only: this module parses text already read by the caller. It
 * never touches the filesystem itself.
 */

type PropScalar = string | number | boolean;
type PropValue = PropScalar | PropValue[] | { [key: string]: PropValue };
type PropMap = { [key: string]: PropValue };

const PROP_PAIR_TOKEN = /<prop\.pair>|<\/prop\.pair>/g;
const PROP_KEY = /<prop\.pair>\s*<key>([^<]*)<\/key>/g;

function parsePropPairs(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  PROP_KEY.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROP_KEY.exec(text)) !== null) {
    const key = m[1] as string;
    const valueStart = m.index + m[0].length;
    let depth = 0;
    let end = -1;
    PROP_PAIR_TOKEN.lastIndex = valueStart;
    let tok: RegExpExecArray | null;
    while ((tok = PROP_PAIR_TOKEN.exec(text)) !== null) {
      if (tok[0] === "<prop.pair>") depth += 1;
      else if (depth === 0) {
        end = tok.index;
        break;
      } else depth -= 1;
    }
    if (end === -1) break;
    out.push([key, text.slice(valueStart, end)]);
    PROP_KEY.lastIndex = end + "</prop.pair>".length;
  }
  return out;
}

function unescapeXmlEntities(s: string): string {
  const entities: Record<string, string> = {
    lt: "<",
    gt: ">",
    apos: "'",
    quot: '"',
    amp: "&",
  };
  return s.replace(
    /&(lt|gt|apos|quot|amp);/g,
    (whole, name: string) => entities[name] ?? whole,
  );
}

function parsePropValue(v: string): PropValue {
  const trimmed = v.trim();
  if (trimmed.startsWith("<prop.list>")) {
    const inner = trimmed.slice("<prop.list>".length);
    const cut = inner.lastIndexOf("</prop.list>");
    return parsePropMap(cut >= 0 ? inner.slice(0, cut) : inner);
  }
  const strMatch = trimmed.match(/^<(string|ustring)>([\s\S]*)<\/\1>$/);
  if (strMatch !== null) {
    const inner = strMatch[2] as string;
    if (inner.startsWith("&lt;")) {
      const un = unescapeXmlEntities(inner);
      return un.includes("<prop.pair>") ? parsePropMap(un) : un;
    }
    return inner;
  }
  const numMatch = trimmed.match(/^<(?:int|float)[^>]*>([-\d.eE+]+)<\//);
  if (numMatch !== null) return Number(numMatch[1]);
  if (trimmed.startsWith("<true/>")) return true;
  if (trimmed.startsWith("<false/>")) return false;
  if (trimmed.startsWith("<array>")) {
    return [...trimmed.matchAll(/<string>([^<]*)<\/string>/g)].map(
      (x) => x[1] as string,
    );
  }
  return trimmed.slice(0, 60);
}

function parsePropMap(text: string): PropMap {
  const obj: PropMap = {};
  for (const [k, x] of parsePropPairs(text)) obj[k] = parsePropValue(x);
  return obj;
}

function asMap(v: PropValue | undefined): PropMap | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
}

function asBool(v: PropValue | undefined): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function asNumber(v: PropValue | undefined): number | null {
  return typeof v === "number" ? v : null;
}

function asStringArray(v: PropValue | undefined): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
}

/** Fractional rect inside the window client area (0..1 on each axis). */
export type DockFractionRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/**
 * A rect in points on the host's screen coordinate space — structurally
 * identical to `PanelFrame`, declared here so this module stays free of
 * a panels dependency.
 */
export type DockPointRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** One docked panel group (a tab group rendered as one rect). */
export type DockLeaf = {
  /** Sub1/Sub2 choices from the top-level frame to this leaf. */
  readonly path: readonly ("Sub1" | "Sub2")[];
  /** Panel ids sharing this tab group, e.g. ["AE Render Queue","AE Timeline"]. */
  readonly tabIDs: readonly string[];
  /** Index into tabIDs of the shown tab, or null when unset. */
  readonly currentTab: number | null;
  /** False when any ancestor splitter branch is collapsed (Sub*Vis=false). */
  readonly visible: boolean;
  /** Position as fractions of the window client area. */
  readonly rect: DockFractionRect;
};

export type WorkspaceDockTree = {
  /** `UserName` value — the workspace's display name, when present. */
  readonly userName: string | null;
  readonly leaves: readonly DockLeaf[];
};

function splitRect(
  rect: DockFractionRect,
  orient: boolean,
  place: number,
): [DockFractionRect, DockFractionRect] {
  if (orient) {
    return [
      { x: rect.x, y: rect.y, width: rect.width * place, height: rect.height },
      {
        x: rect.x + rect.width * place,
        y: rect.y,
        width: rect.width * (1 - place),
        height: rect.height,
      },
    ];
  }
  return [
    { x: rect.x, y: rect.y, width: rect.width, height: rect.height * place },
    {
      x: rect.x,
      y: rect.y + rect.height * place,
      width: rect.width,
      height: rect.height * (1 - place),
    },
  ];
}

function walkNode(
  node: PropMap,
  rect: DockFractionRect,
  ancestorsVisible: boolean,
  path: Array<"Sub1" | "Sub2">,
  out: DockLeaf[],
): void {
  const sp = asMap(node.Splitter);
  if (sp !== null) {
    const orient = asBool(sp.Orient) === true;
    const place = asNumber(sp.Place) ?? 0.5;
    const halves = splitRect(rect, orient, place);
    const subs = ["Sub1", "Sub2"] as const;
    for (const [idx, sub] of subs.entries()) {
      const child = asMap(sp[sub]);
      if (child === null) continue;
      const visible = ancestorsVisible && asBool(sp[`${sub}Vis`]) !== false;
      walkNode(child, halves[idx] as DockFractionRect, visible, [...path, sub], out);
    }
    return;
  }
  const frame = asMap(node.Frame) ?? asMap(node.FrameProxy);
  if (frame === null) return;
  const tabIDs = asStringArray(frame.TabIDs);
  if (tabIDs === null || tabIDs.length === 0) return;
  const curr = asNumber(frame.CurrTab);
  out.push({
    path,
    tabIDs,
    currentTab: curr !== null && Number.isInteger(curr) ? curr : null,
    visible: ancestorsVisible && asBool(frame.Vis) !== false,
    rect,
  });
}

/**
 * Parses one workspace XML file's text into its dock tree. Returns
 * `leaves: []` for files without a `TopLevelFrame-0` dock tree (e.g.
 * store-index files) rather than throwing — absence is data.
 */
export function parseWorkspaceDockTree(xmlText: string): WorkspaceDockTree {
  const top = parsePropMap(xmlText);
  const userNameRaw = top.UserName;
  const userName = typeof userNameRaw === "string" ? userNameRaw : null;
  const tlf = asMap(top["TopLevelFrame-0"]);
  const leaves: DockLeaf[] = [];
  if (tlf !== null) {
    walkNode(tlf, { x: 0, y: 0, width: 1, height: 1 }, true, [], leaves);
  }
  return { userName, leaves };
}

/**
 * Finds the visible dock leaf containing `panelId` (e.g. `"AE Timeline"`).
 * Hidden leaves are skipped — a collapsed group cannot receive GUI
 * input even though the panel is nominally open.
 */
export function findVisiblePanelLeaf(
  tree: WorkspaceDockTree,
  panelId: string,
): DockLeaf | null {
  return (
    tree.leaves.find((l) => l.visible && l.tabIDs.includes(panelId)) ?? null
  );
}

/**
 * Projects a leaf's fractional rect onto the window's client area,
 * expressed in points. `clientArea` is the caller-measured client rect
 * (window frame minus title/tab chrome); the XML fractions were verified
 * against AE 2027's client area, so the caller owns the chrome offset —
 * this function only applies the split fractions.
 */
export function dockLeafFrame(
  leaf: DockLeaf,
  clientArea: DockPointRect,
): DockPointRect {
  return {
    x: clientArea.x + leaf.rect.x * clientArea.width,
    y: clientArea.y + leaf.rect.y * clientArea.height,
    width: leaf.rect.width * clientArea.width,
    height: leaf.rect.height * clientArea.height,
  };
}
