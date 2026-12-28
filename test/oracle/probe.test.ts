import { describe, expect, it } from "vitest";
import { renderProbeJsx } from "../../scripts/realhost-oracle/probe.mjs";

describe("renderProbeJsx", () => {
  it("embeds the observation path and keeps ES3-safe structure", () => {
    const jsx = renderProbeJsx("/tmp/oracle probe/out.json");
    expect(jsx).toContain('var OUT_PATH = "/tmp/oracle probe/out.json";');
    expect(jsx).toContain("app.project");
    expect(jsx).toContain("instanceof CompItem");
    // No ES5+ syntax may leak into the ExtendScript source.
    expect(jsx).not.toMatch(/=>|\bconst\b|\blet\b|JSON\.stringify/);
  });

  it("normalizes backslashes for the ExtendScript File path", () => {
    const jsx = renderProbeJsx("C:\\oracle\\out.json");
    expect(jsx).toContain('var OUT_PATH = "C:/oracle/out.json";');
  });
});
