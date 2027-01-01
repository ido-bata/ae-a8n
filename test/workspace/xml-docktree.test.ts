/**
 * Tests for the workspace XML dock-tree parser (#603).
 *
 * Fixtures are synthetic prop.map XML replicating the structure verified
 * on a real AE 2027 host (ModifiedWorkspaces-J, 2026-12-02): recursive
 * Splitter nodes with Orient/Place fractions and Sub*Vis flags, leaves
 * carrying Frame/FrameProxy { CurrTab, TabIDs }, and HTML-escaped inner
 * prop.lists inside <string> values.
 */

import { describe, expect, it } from "vitest";

import {
  dockLeafFrame,
  findVisiblePanelLeaf,
  parseWorkspaceDockTree,
} from "../../src/workspace-xml/docktree.js";

const pair = (key: string, value: string) =>
  `<prop.pair><key>${key}</key>${value}</prop.pair>`;

const tabGroup = (tabs: string[], extra = "") =>
  `<prop.list>${pair(
    "TabIDs",
    `<array><array.type><string/></array.type>${tabs
      .map((t) => `<string>${t}</string>`)
      .join("")}</array>`,
  )}${extra}</prop.list>`;

const leaf = (inner: string) => `<prop.list>${inner}</prop.list>`;

function workspaceXml(opts: { timelineVis?: boolean } = {}): string {
  const timelineVis = pair("Sub2Vis", opts.timelineVis === false ? "<false/>" : "<true/>");
  return `<?xml version='1.0'?>
<prop.map version='4'><prop.list>
${pair("UserName", "<ustring>すべてのパネル</ustring>")}
${pair(
  "TopLevelFrame-0",
  `<prop.list>
    ${pair("HasToolBar", "<true/>")}
    ${pair(
      "Splitter",
      `<prop.list>
        ${pair("Orient", "<false/>")}
        ${pair("Place", "<float>0.5</float>")}
        ${pair(
          "Sub1",
          `<prop.list>${pair(
            "Splitter",
            `<prop.list>
              ${pair("Orient", "<false/>")}
              ${pair("Place", "<float>0.7</float>")}
              ${pair("Sub1", leaf(pair("Frame", tabGroup(["AE Project"], pair("CurrTab", "<int type='unsigned' size='32'>0</int>")))))}
              ${pair("Sub2", leaf(pair("FrameProxy", tabGroup(["AE Render Queue", "AE Timeline"]))))}
              ${pair("Sub1Vis", "<true/>")}
              ${timelineVis}
            </prop.list>`,
          )}</prop.list>`,
        )}
        ${pair("Sub2", leaf(pair("Frame", tabGroup(["AE Composition"]))))}
        ${pair("Sub1Vis", "<true/>")}
        ${pair("Sub2Vis", "<true/>")}
      </prop.list>`,
    )}
  </prop.list>`,
)}
</prop.list></prop.map>`;
}

describe("workspace dock-tree parser", () => {
  it("extracts UserName and walks the splitter tree into fractional leaf rects", () => {
    const tree = parseWorkspaceDockTree(workspaceXml());
    expect(tree.userName).toBe("すべてのパネル");
    expect(tree.leaves).toHaveLength(3);

    const project = tree.leaves.find((l) => l.tabIDs.includes("AE Project"));
    expect(project?.rect.x).toBeCloseTo(0);
    expect(project?.rect.y).toBeCloseTo(0);
    expect(project?.rect.width).toBeCloseTo(1);
    expect(project?.rect.height).toBeCloseTo(0.35);
    expect(project?.visible).toBe(true);
    expect(project?.currentTab).toBe(0);

    const timeline = tree.leaves.find((l) => l.tabIDs.includes("AE Timeline"));
    expect(timeline?.tabIDs).toEqual(["AE Render Queue", "AE Timeline"]);
    expect(timeline?.rect.x).toBeCloseTo(0);
    expect(timeline?.rect.y).toBeCloseTo(0.35);
    expect(timeline?.rect.width).toBeCloseTo(1);
    expect(timeline?.rect.height).toBeCloseTo(0.15);
    expect(timeline?.path).toEqual(["Sub1", "Sub2"]);

    const comp = tree.leaves.find((l) => l.tabIDs.includes("AE Composition"));
    expect(comp?.rect.y).toBeCloseTo(0.5);
    expect(comp?.rect.height).toBeCloseTo(0.5);
    expect(comp?.path).toEqual(["Sub2"]);
  });

  it("marks collapsed branches invisible and hides them from findVisiblePanelLeaf", () => {
    const tree = parseWorkspaceDockTree(workspaceXml({ timelineVis: false }));
    const timeline = tree.leaves.find((l) => l.tabIDs.includes("AE Timeline"));
    expect(timeline?.visible).toBe(false);
    expect(findVisiblePanelLeaf(tree, "AE Timeline")).toBeNull();
    // Sibling leaves stay visible.
    expect(findVisiblePanelLeaf(tree, "AE Project")?.visible).toBe(true);
  });

  it("returns the matching leaf via findVisiblePanelLeaf", () => {
    const tree = parseWorkspaceDockTree(workspaceXml());
    const leaf = findVisiblePanelLeaf(tree, "AE Timeline");
    expect(leaf?.rect.height).toBeCloseTo(0.15);
  });

  it("handles escaped inner prop.lists inside string values", () => {
    const xml = `<?xml version='1.0'?><prop.map version='4'><prop.list>
${pair("UserName", "<ustring>Data</ustring>")}
${pair(
  "TopLevelFrame-0",
  `<prop.list>${pair(
    "Splitter",
    `<prop.list>
      ${pair("Orient", "<true/>")}
      ${pair("Place", "<float>0.25</float>")}
      ${pair("Sub1", leaf(pair("FrameProxy", tabGroup(["AE Timeline"], pair("HidTabState-0", `<string>&lt;prop.list&gt;&lt;prop.pair&gt;&lt;key&gt;Locked&lt;/key&gt;&lt;int type='signed' size='32'&gt;1&lt;/int&gt;&lt;/prop.pair&gt;&lt;/prop.list&gt;</string>`)))))}
      ${pair("Sub2", leaf(pair("Frame", tabGroup(["AE Composition"]))))}
      ${pair("Sub1Vis", "<true/>")}
      ${pair("Sub2Vis", "<true/>")}
    </prop.list>`,
  )}</prop.list>`,
)}</prop.list></prop.map>`;
    const tree = parseWorkspaceDockTree(xml);
    const timeline = findVisiblePanelLeaf(tree, "AE Timeline");
    // Orient=true splits on x: Sub1 is the left 25%.
    expect(timeline?.rect.x).toBeCloseTo(0);
    expect(timeline?.rect.width).toBeCloseTo(0.25);
    expect(timeline?.rect.height).toBeCloseTo(1);
  });

  it("projects a leaf's fractional rect onto a point client area", () => {
    const tree = parseWorkspaceDockTree(workspaceXml());
    const timeline = findVisiblePanelLeaf(tree, "AE Timeline");
    expect(timeline).not.toBeNull();
    const frame = dockLeafFrame(timeline!, {
      x: 80,
      y: 100,
      width: 1710,
      height: 900,
    });
    expect(frame.x).toBeCloseTo(80);
    expect(frame.y).toBeCloseTo(100 + 0.35 * 900);
    expect(frame.width).toBeCloseTo(1710);
    expect(frame.height).toBeCloseTo(0.15 * 900);
  });

  it("returns empty leaves for XML without a TopLevelFrame-0 dock tree", () => {
    const tree = parseWorkspaceDockTree(
      `<prop.map version='4'><prop.list>${pair("UserName", "<ustring>x</ustring>")}</prop.list></prop.map>`,
    );
    expect(tree.userName).toBe("x");
    expect(tree.leaves).toEqual([]);
  });
});
