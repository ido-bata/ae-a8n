/**
 * Shared workspace-XML dock-tree locator for the timeline PoCs
 * (issue #603 finding, verified on real AE 2027 ja install).
 *
 * AE persists each workspace's dock tree under
 * ~/Library/Preferences/Adobe/After Effects/<ver>/ModifiedWorkspaces-<loc>/
 * UserWorkspace*.xml as prop.map XML. Splitter nodes carry
 * Orient/Place fractions plus Sub1/Sub2 with *Vis flags (false =
 * collapsed branch); leaves carry Frame/FrameProxy {CurrTab, TabIDs}.
 * The デフォルト workspace keeps the Render Queue+Timeline group
 * collapsed — the root cause of the mechanism-absent sweeps — while
 * すべてのパネル docks Timeline as a visible strip.
 *
 * Read-only: parses files AE owns; never writes.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROP_PAIR_TOKEN = /<prop\.pair>|<\/prop\.pair>/g;
const PROP_KEY = /<prop\.pair>\s*<key>([^<]*)<\/key>/g;

function parsePropPairs(text) {
  const out = [];
  PROP_KEY.lastIndex = 0;
  let m;
  while ((m = PROP_KEY.exec(text))) {
    const key = m[1];
    const valueStart = m.index + m[0].length;
    let depth = 0;
    let end = -1;
    PROP_PAIR_TOKEN.lastIndex = valueStart;
    let tok;
    while ((tok = PROP_PAIR_TOKEN.exec(text))) {
      if (tok[0] === "<prop.pair>") depth += 1;
      else if (depth === 0) { end = tok.index; break; }
      else depth -= 1;
    }
    if (end === -1) break;
    out.push([key, text.slice(valueStart, end)]);
    PROP_KEY.lastIndex = end + "</prop.pair>".length;
  }
  return out;
}

function unescapeXmlEntities(s) {
  return s.replace(/&(lt|gt|apos|quot|amp);/g, (whole, name) => ({
    lt: "<", gt: ">", apos: "'", quot: '"', amp: "&",
  })[name] ?? whole);
}

function parsePropValue(v) {
  v = v.trim();
  if (v.startsWith("<prop.list>")) {
    const inner = v.slice("<prop.list>".length);
    const cut = inner.lastIndexOf("</prop.list>");
    return parsePropMap(cut >= 0 ? inner.slice(0, cut) : inner);
  }
  const strMatch = v.match(/^<(string|ustring)>([\s\S]*)<\/\1>$/);
  if (strMatch) {
    const inner = strMatch[2];
    if (inner.startsWith("&lt;")) {
      const un = unescapeXmlEntities(inner);
      return un.includes("<prop.pair>") ? parsePropMap(un) : un;
    }
    return inner;
  }
  const numMatch = v.match(/^<(?:int|float)[^>]*>([-\d.eE+]+)<\//);
  if (numMatch) return Number(numMatch[1]);
  if (v.startsWith("<true/>")) return true;
  if (v.startsWith("<false/>")) return false;
  if (v.startsWith("<array>")) {
    return [...v.matchAll(/<string>([^<]*)<\/string>/g)].map((x) => x[1]);
  }
  return v.slice(0, 60);
}

function parsePropMap(text) {
  const obj = {};
  for (const [k, x] of parsePropPairs(text)) obj[k] = parsePropValue(x);
  return obj;
}

function findTimelineLeaf(node, rect) {
  if (node === null || typeof node !== "object") return null;
  const sp = node.Splitter;
  if (sp !== null && typeof sp === "object") {
    const orient = sp.Orient === true;
    const place = typeof sp.Place === "number" ? sp.Place : 0.5;
    const [x, y, w, h] = rect;
    const halves = orient
      ? [[x, y, w * place, h], [x + w * place, y, w * (1 - place), h]]
      : [[x, y, w, h * place], [x, y + h * place, w, h * (1 - place)]];
    for (const [idx, sub] of ["Sub1", "Sub2"].entries()) {
      if (!(sub in sp)) continue;
      if (sp[`${sub}Vis`] === false) continue;
      const hit = findTimelineLeaf(sp[sub], halves[idx]);
      if (hit) return hit;
    }
    return null;
  }
  const frame = node.Frame ?? node.FrameProxy;
  if (frame !== null && typeof frame === "object" &&
      Array.isArray(frame.TabIDs) && frame.TabIDs.includes("AE Timeline")) {
    return rect;
  }
  return null;
}

/**
 * Returns the visible AE Timeline panel-group rect for `workspaceName`
 * expressed in the same coordinate space as `frame` ({x,y,width,height}
 * in points), or null when the workspace file is absent or the group is
 * collapsed. Fractions apply to the window client area, so the result is
 * approximate — callers expand it and let the comp.time sweep stay the
 * oracle.
 *
 * `options.versionDir` scopes the scan to one AE preferences version
 * directory (e.g. "27.0"); `options.preferencesDir` names that directory
 * explicitly. One of them is required — scanning every installed AE
 * version lets a fresher workspace file from a different AE satisfy the
 * lookup and produce a stale rect.
 */
export function workspaceTimelineRect(workspaceName, frame, options = {}) {
  const prefsBase = join(homedir(), "Library", "Preferences", "Adobe", "After Effects");
  let prefsDirs = [];
  if (options.preferencesDir !== undefined) {
    prefsDirs = [options.preferencesDir];
  } else if (options.versionDir !== undefined) {
    prefsDirs = [join(prefsBase, options.versionDir)];
  } else {
    throw new Error("workspaceTimelineRect requires options.versionDir or options.preferencesDir");
  }
  for (const verDir of prefsDirs) {
    // Store names carry a locale suffix on real installs
    // (ModifiedWorkspaces-J observed on AE 2027 ja).
    let storeDirs = [];
    try {
      storeDirs = readdirSync(verDir).filter((d) => d.startsWith("ModifiedWorkspaces"));
    } catch { continue; }
    const files = [];
    for (const store of storeDirs) {
      const storePath = join(verDir, store);
      try {
        const stat = statSync(storePath);
        if (stat.isFile()) {
          files.push(storePath);
          continue;
        }
        for (const e of readdirSync(storePath, { withFileTypes: true })) {
          if (e.isFile() && e.name.endsWith(".xml")) files.push(join(storePath, e.name));
        }
      } catch { /* unreadable — skip */ }
    }
    // AE rewrites only the active workspace's file on quit, so sibling
    // files go stale — a weeks-old file can still claim the same
    // UserName and describe a layout that no longer exists. Freshest
    // match wins.
    files.sort((a, b) => {
      try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
    });
    for (const filePath of files) {
      let top;
      try { top = parsePropMap(readFileSync(filePath, "utf8")); } catch { continue; }
      if (top.UserName !== workspaceName) continue;
      const tlf = top["TopLevelFrame-0"];
      if (tlf === null || typeof tlf !== "object") continue;
      const r = findTimelineLeaf(tlf, [frame.x, frame.y, frame.width, frame.height]);
      if (r !== null) {
        return { x: r[0], y: r[1], width: r[2], height: r[3], file: filePath };
      }
    }
  }
  return null;
}
