/**
 * Cua Driver backend contract tests (#637, B04).
 *
 * Everything here runs against a fake `CuaClient` — scripted
 * `CuaRawResult`s and a call recorder. This proves the *contract*:
 * capability honesty, owned-attribution gating, snapshot-fresh element
 * tokens, ambiguous/stale/denied/backend-lost/unknown-outcome refusals,
 * and the absence of silent fallback or blind resend. It does NOT
 * prove the driver works on a real host — that stays `unverified`
 * until the #636 execution-boundary qualification lane exists.
 */

import { describe, expect, it } from "vitest";

import { CuaGuiBackend, cuaVersionMatches, mapRawResult } from "../../src/cua/backend.js";
import {
  CUA_CAPABILITIES,
  CUA_DRIVER_EVALUATED_VERSION,
  cuaCapability,
  cuaDefaultRouteCapabilities,
} from "../../src/cua/capabilities.js";
import type { CuaClient, CuaRawResult } from "../../src/cua/client.js";
import type { CuaTarget } from "../../src/cua/types.js";

/** A scripted fake transport: queued results, full call recording. */
function fakeClient(script: {
  readonly byTool?: Readonly<Record<string, CuaRawResult | CuaRawResult[]>>;
  readonly fallback?: CuaRawResult;
}) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const queues = new Map<string, CuaRawResult[]>();
  for (const [tool, value] of Object.entries(script.byTool ?? {})) {
    queues.set(tool, Array.isArray(value) ? [...value] : [value]);
  }
  const client: CuaClient = {
    call(tool, args) {
      calls.push({ tool, args });
      const queue = queues.get(tool);
      if (queue !== undefined && queue.length > 0) {
        return Promise.resolve(queue.length === 1 ? queue[0]! : queue.shift()!);
      }
      return Promise.resolve(
        script.fallback ?? { ok: true, structured: { ok: true } },
      );
    },
  };
  return { client, calls };
}

const ok = (structured: unknown): CuaRawResult => ({ ok: true, structured });
const transportFail = (message = "daemon gone"): CuaRawResult => ({
  ok: false,
  error: { message, transport: true },
});

const OWNED: CuaTarget = { pid: 4242, windowId: 77, attribution: "owned" };

const WINDOW_ROW = {
  window_id: 77,
  pid: 4242,
  app_name: "After Effects",
  title: "ae-a8n fixture",
  layer: 0,
  is_on_screen: true,
  kind: "standard",
};

const STATE_WITH_SNAPSHOT = {
  structuredContent: {
    snapshot_id: "snap-1",
    tree_markdown: "- AXWindow …",
    elements: [{ element_token: "snap-1:3", role: "AXButton" }],
  },
};

function backendWith(script: Parameters<typeof fakeClient>[0]) {
  const { client, calls } = fakeClient(script);
  return {
    calls,
    backend: new CuaGuiBackend({ client, platform: "darwin" }),
  };
}

describe("B01 capability table", () => {
  it("covers every declared capability id exactly once", () => {
    const ids = CUA_CAPABILITIES.map((capability) => capability.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const capability of CUA_CAPABILITIES) {
      expect(cuaCapability(capability.id)).toBe(capability);
    }
  });

  it("keeps pixel drag, foreground delivery and desktop-global off the default routes", () => {
    const defaults = cuaDefaultRouteCapabilities().map((capability) => capability.id);
    expect(defaults).not.toContain("semantic-drag");
    expect(defaults).not.toContain("semantic-hotkey");
    expect(defaults).not.toContain("foreground-delivery");
    expect(defaults).not.toContain("desktop-global");
    expect(defaults).not.toContain("ime-composition");
    expect(defaults).not.toContain("launch-background");
    expect(cuaCapability("launch-background")).toMatchObject({ support: "unsupported", tools: ["launch_app"] });
  });

  it("never claims real-host verification — the qualified lane has not run", () => {
    for (const capability of CUA_CAPABILITIES) {
      expect(capability.verification).not.toBe("verified on real host");
    }
    expect(CUA_DRIVER_EVALUATED_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("discovery and transport honesty", () => {
  it("maps a missing binary to failed/unavailable, never a fallback", async () => {
    const { backend } = backendWith({
      fallback: { ok: false, error: { code: "ENOENT", message: "spawn cua-driver ENOENT", transport: true } },
    });
    const result = await backend.listWindows();
    expect(result.verdict).toBe("failed");
    expect(result.refusal?.code).toBe("unavailable");
  });

  it("maps daemon loss to failed/backend-lost and does not retry", async () => {
    const { backend, calls } = backendWith({ fallback: transportFail() });
    const result = await backend.listWindows();
    expect(result.verdict).toBe("failed");
    expect(result.refusal?.code).toBe("backend-lost");
    expect(calls).toHaveLength(1);
  });

  it("mapRawResult keeps structured payloads as performed evidence", () => {
    const payload = { windows: [] };
    const result = mapRawResult(ok(payload), "list_windows");
    expect(result.verdict).toBe("performed");
    expect(result.value).toEqual(payload);
  });
});

describe("window enumeration and resolution", () => {
  it("lists windows and narrows by pid/app/on_screen_only", async () => {
    const { backend, calls } = backendWith({
      byTool: { list_windows: ok({ windows: [WINDOW_ROW] }) },
    });
    const result = await backend.listWindows({ pid: 4242, app: "After Effects" });
    expect(result.verdict).toBe("performed");
    expect(result.value).toHaveLength(1);
    expect(result.value?.[0]?.windowId).toBe(77);
    expect(calls[0]?.args).toMatchObject({ pid: 4242, app: "After Effects" });
  });

  it("resolveWindow returns unproven attribution — the backend never asserts ownership", async () => {
    const { backend } = backendWith({
      byTool: { list_windows: ok({ windows: [WINDOW_ROW] }) },
    });
    const result = await backend.resolveWindow({ pid: 4242, title: "fixture" });
    expect(result.verdict).toBe("performed");
    expect(result.value?.attribution).toBe("unproven");
    expect(result.value?.windowId).toBe(77);
  });

  it("resolveWindow refuses ambiguous-target instead of picking the first row", async () => {
    const { backend } = backendWith({
      byTool: {
        list_windows: ok({
          windows: [WINDOW_ROW, { ...WINDOW_ROW, window_id: 78, title: "ae-a8n fixture 2" }],
        }),
      },
    });
    const result = await backend.resolveWindow({ pid: 4242, title: "fixture" });
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("ambiguous-target");
  });

  it("resolveWindow refuses when nothing matches", async () => {
    const { backend } = backendWith({ byTool: { list_windows: ok({ windows: [] }) } });
    const result = await backend.resolveWindow({ pid: 9999 });
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("unavailable");
  });
});

describe("observation", () => {
  it("records the snapshot id so later element tokens can be freshness-checked", async () => {
    const { backend } = backendWith({
      byTool: { get_window_state: ok(STATE_WITH_SNAPSHOT) },
    });
    const result = await backend.windowState(OWNED);
    expect(result.verdict).toBe("performed");
    expect(result.value?.snapshotId).toBe("snap-1");
    expect(result.value?.hasTree).toBe(true);
  });

  it("refuses observation on non-owned attribution before touching the driver", async () => {
    const { backend, calls } = backendWith({ fallback: ok({}) });
    for (const attribution of ["foreign", "unmatched", "unproven"] as const) {
      const result = await backend.windowState({ ...OWNED, attribution });
      expect(result.verdict).toBe("refused");
      expect(result.refusal?.code).toBe("unproven");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("semantic actions", () => {
  it("performs a token action issued by this backend's latest observation", async () => {
    const { backend, calls } = backendWith({
      byTool: {
        get_window_state: ok(STATE_WITH_SNAPSHOT),
        click: ok({ structuredContent: { effect: "confirmed" } }),
      },
    });
    await backend.windowState(OWNED);
    const result = await backend.act(OWNED, {
      kind: "click",
      elementToken: "snap-1:3",
    });
    expect(result.verdict).toBe("performed");
    expect(result.value?.effect).toBe("confirmed");
    const clickCall = calls.find((call) => call.tool === "click");
    expect(clickCall?.args).toMatchObject({ pid: 4242, element_token: "snap-1:3" });
  });

  it("refuses stale-target when the token predates the latest observation", async () => {
    const { backend, calls } = backendWith({
      byTool: {
        get_window_state: [
          ok({ structuredContent: { snapshot_id: "snap-1", elements: [] } }),
          ok({ structuredContent: { snapshot_id: "snap-2", elements: [] } }),
        ],
      },
    });
    await backend.windowState(OWNED);
    await backend.windowState(OWNED);
    const result = await backend.act(OWNED, {
      kind: "click",
      elementToken: "snap-1:3",
    });
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("stale-target");
    expect(calls.filter((call) => call.tool === "click")).toHaveLength(0);
  });

  it("refuses element tokens the backend never issued", async () => {
    const { backend, calls } = backendWith({ fallback: ok({}) });
    const result = await backend.act(OWNED, {
      kind: "click",
      elementToken: "foreign-snap:9",
    });
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("stale-target");
    expect(calls).toHaveLength(0);
  });

  it("refuses mutation on non-owned attribution before capability checks", async () => {
    const { backend, calls } = backendWith({ fallback: ok({}) });
    const result = await backend.act(
      { ...OWNED, attribution: "foreign" },
      { kind: "click", x: 10, y: 10 },
    );
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("unproven");
    expect(calls).toHaveLength(0);
  });

  it("refuses restricted routes (pixel drag) without explicit opt-in", async () => {
    const { backend, calls } = backendWith({ fallback: ok({}) });
    const result = await backend.act(OWNED, {
      kind: "drag",
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
    });
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("unsupported");
    expect(result.refusal?.detail).toContain("allowRestricted");
    expect(calls).toHaveLength(0);

    const opted = await backend.act(
      OWNED,
      { kind: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
      { allowRestricted: true },
    );
    expect(opted.verdict).toBe("performed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tool).toBe("drag");
  });

  it("maps effect:unverifiable to indeterminate/unknown-outcome and never resends", async () => {
    const { backend, calls } = backendWith({
      byTool: {
        type_text: ok({ structuredContent: { effect: "unverifiable" } }),
      },
    });
    const result = await backend.act(OWNED, { kind: "type-text", text: "hello" });
    expect(result.verdict).toBe("indeterminate");
    expect(result.refusal?.code).toBe("unknown-outcome");
    expect(calls.filter((call) => call.tool === "type_text")).toHaveLength(1);
  });

  it("maps driver refusals to typed verdicts, including consent denials", async () => {
    const { backend } = backendWith({
      byTool: {
        invoke_menu: ok({
          structuredContent: {
            ok: false,
            error: { code: "automation_consent_required", message: "Automation consent needed" },
          },
        }),
      },
    });
    const result = await backend.act(OWNED, {
      kind: "invoke-menu",
      path: ["File", "Save"],
    });
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("denied");
  });

  it("keeps hotkey chords off the default route per B01", async () => {
    const { backend, calls } = backendWith({ fallback: ok({}) });
    const refused = await backend.act(OWNED, { kind: "hotkey", keys: ["cmd", "s"] });
    expect(refused.verdict).toBe("refused");
    expect(refused.refusal?.code).toBe("unsupported");
    expect(calls).toHaveLength(0);

    const opted = await backend.act(
      OWNED,
      { kind: "hotkey", keys: ["cmd", "s"] },
      { allowRestricted: true },
    );
    expect(opted.verdict).toBe("performed");
    expect(calls[0]?.tool).toBe("hotkey");
    expect(calls[0]?.args).toMatchObject({ keys: ["cmd", "s"] });
  });

  it("emits one audit record per driver call and never lets the sink change a verdict", async () => {
    const records: { tool: string; verdict: string; code: string | null }[] = [];
    const { client } = fakeClient({
      byTool: { click: ok({ structuredContent: { effect: "confirmed" } }) },
    });
    const backend = new CuaGuiBackend({
      client,
      platform: "darwin",
      onAudit: (record) => {
        records.push({ tool: record.tool, verdict: record.verdict, code: record.code });
        if (record.tool === "click") {
          throw new Error("sink failure must not propagate");
        }
      },
    });
    const result = await backend.act(OWNED, { kind: "click", x: 5, y: 6 });
    expect(result.verdict).toBe("performed");
    expect(records).toEqual([{ tool: "click", verdict: "performed", code: null }]);
  });

  it("rejects out-of-contract verify predicate counts", async () => {
    const { backend, calls } = backendWith({ fallback: ok({}) });
    const result = await backend.verify(OWNED, []);
    expect(result.verdict).toBe("refused");
    expect(result.refusal?.code).toBe("unsupported");
    expect(calls).toHaveLength(0);
  });
});

describe("version honesty", () => {
  it("flags evaluated-version match, mismatch and unparseable strings", () => {
    expect(cuaVersionMatches("cua-driver 0.73.7")).toBe(true);
    expect(cuaVersionMatches("cua-driver 0.99.0")).toBe(false);
    expect(cuaVersionMatches("cua-driver dev-build")).toBeNull();
    expect(cuaVersionMatches(null)).toBeNull();
  });
});

describe("session lifecycle", () => {
  it("forwards the explicit session label to window reads and session end", async () => {
    const { client, calls } = fakeClient({ fallback: ok({}) });
    const backend = new CuaGuiBackend({ client, session: "ae-a8n-637", platform: "darwin" });
    await backend.listWindows({ pid: OWNED.pid });
    await backend.windowState(OWNED);
    await backend.endSession();
    expect(calls).toEqual([
      { tool: "list_windows", args: { pid: OWNED.pid, session: "ae-a8n-637" } },
      { tool: "get_window_state", args: { pid: OWNED.pid, window_id: OWNED.windowId, session: "ae-a8n-637" } },
      { tool: "end_session", args: { session: "ae-a8n-637" } },
    ]);
  });

  it("never issues cua-driver stop — the daemon is shared", async () => {
    const { client, calls } = fakeClient({ fallback: ok({}) });
    const backend = new CuaGuiBackend({ client, platform: "darwin" });
    await backend.endSession();
    await backend.listWindows();
    expect(calls.every((call) => call.tool !== "stop")).toBe(true);
  });
});
