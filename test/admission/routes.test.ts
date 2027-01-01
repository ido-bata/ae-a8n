/**
 * Route record + admission gate fault fixtures (#641 D03).
 *
 * Covers the contract's deny list: unknown route, unqualified route,
 * owner mismatch, platform mismatch, backend version mismatch/missing,
 * quarantined gate after bad closure, nested/raw routes (empty
 * allowlist refuses command-shaped admissions), and the shipped
 * `debug-routes.json` record parsing + every real-host route staying
 * refused on this platform.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { assessContainment } from "../../src/admission/containment.js";
import { RouteGate, RouteAdmissionError } from "../../src/admission/gate.js";
import {
  admitRoute,
  loadRouteRecord,
  parseRouteRecord,
  type RouteRecord,
} from "../../src/admission/routes.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function recordWith(routes: unknown[]): RouteRecord {
  return parseRouteRecord(JSON.stringify({ version: 1, routes }));
}

const BASE_ROUTE = {
  id: "r1",
  platform: "any",
  backend: "ae-bridge",
  version: "any",
  entrypoint: "src/api",
  owner: "ae-a8n",
  scope: ["launch"],
  allowlist: [],
  containment: "none",
  deadline: "T=1000 D=2000",
  tmpRoot: ".tmp",
  postcondition: "zero residuals",
  evidence: "test",
  qualification: "qualified",
};

describe("route record parsing", () => {
  it("accepts a well-formed record", () => {
    const record = recordWith([BASE_ROUTE]);
    expect(record.routes).toHaveLength(1);
    expect(record.routes[0]?.owner).toBe("ae-a8n");
  });

  it("rejects malformed entries and bad enums", () => {
    expect(() => recordWith([{ ...BASE_ROUTE, qualification: "maybe" }])).toThrow(
      /malformed/,
    );
    expect(() => recordWith([{ ...BASE_ROUTE, backend: "magic" }])).toThrow(/malformed/);
    expect(() => recordWith([{ ...BASE_ROUTE, containment: "vibes" }])).toThrow(/malformed/);
    expect(() => parseRouteRecord("{}")).toThrow(/version/);
  });
});

describe("admitRoute", () => {
  const record = recordWith([BASE_ROUTE]);

  it("admits a qualified route for the right owner/platform", () => {
    const admission = admitRoute(record, "darwin", "r1", "ae-a8n");
    expect(admission.admit).toBe(true);
  });

  it("refuses unknown route ids — nested/raw routes cannot self-declare", () => {
    const admission = admitRoute(record, "darwin", "raw-cgevent-post", "ae-a8n");
    expect(admission.admit).toBe(false);
    if (!admission.admit) {
      expect(admission.reason).toContain("no route record entry");
    }
  });

  it("refuses owner mismatch — records are owner/scope-bound", () => {
    const admission = admitRoute(record, "darwin", "r1", "other-owner");
    expect(admission.admit).toBe(false);
  });

  it("refuses platform mismatch", () => {
    const winOnly = recordWith([{ ...BASE_ROUTE, platform: "win32" }]);
    const admission = admitRoute(winOnly, "darwin", "r1", "ae-a8n");
    expect(admission.admit).toBe(false);
  });

  it("refuses unqualified and unknown qualifications with their blocked reason", () => {
    const unq = recordWith([
      { ...BASE_ROUTE, qualification: "unqualified", blockedReason: "no containment" },
    ]);
    const admission = admitRoute(unq, "darwin", "r1", "ae-a8n");
    expect(admission.admit).toBe(false);
    if (!admission.admit) {
      expect(admission.reason).toContain("no containment");
    }
  });

  it("enforces backend version binding: mismatch and missing both refuse", () => {
    const bound = recordWith([{ ...BASE_ROUTE, backend: "cua-driver", version: "0.73.7" }]);
    expect(admitRoute(bound, "darwin", "r1", "ae-a8n", "0.73.7").admit).toBe(true);
    expect(admitRoute(bound, "darwin", "r1", "ae-a8n", "0.99.0").admit).toBe(false);
    expect(admitRoute(bound, "darwin", "r1", "ae-a8n").admit).toBe(false);
  });
});

describe("RouteGate", () => {
  it.each([
    ["win32", "job-object"],
    ["linux", "cgroup-v2"],
    ["darwin", "qualified-isolated-executor"],
    ["win32", "process-group"],
  ] as const)("rejects a record-only %s/%s launch", (platform, containment) => {
    const gate = new RouteGate(recordWith([{ ...BASE_ROUTE, containment }]), platform);
    expect(() => gate.admit("r1", "ae-a8n")).toThrow(RouteAdmissionError);
  });

  it("cannot relabel a bridge entrypoint as an in-process fake", () => {
    const gate = new RouteGate(recordWith([{
      ...BASE_ROUTE, id: "ae-bridge-real-host", backend: "fake-host",
    }]), "win32");
    expect(() => gate.admit("ae-bridge-real-host", "ae-a8n")).toThrow(/Windows: AfterFX\.exe -r.*#721/);
  });

  it.each(["ae-bridge-real-host", "realhost-oracle-u4"])("refuses %s on macOS regardless of the route record", (id) => {
    const forged = recordWith([{
      ...BASE_ROUTE, id, backend: "fake-host", entrypoint: "src/testing/", owner: "forged",
    }]);
    const gate = new RouteGate(forged, "darwin");
    const message = /no pre-launch generation-bound delivery.*ADR-0012/;
    expect(() => gate.admit(id, "ae-a8n")).toThrow(message);
    expect(() => gate.admit(id, "forged")).toThrow(message);
    expect(() => new RouteGate(recordWith([]), "darwin").admit(id, "ae-a8n")).toThrow(message);
    gate.recordClosure(id, "unknown");
    expect(() => gate.admit(id, "ae-a8n")).toThrow(/quarantined/);
  });

  it("refuses admission when containment is unproven even if qualified", () => {
    // qualified record + containment "none" on darwin native backend →
    // assessContainment says unproven → gate refuses before launch.
    const gate = new RouteGate(recordWith([BASE_ROUTE]), "darwin");
    expect(() => gate.admit("r1", "ae-a8n")).toThrow(RouteAdmissionError);
    try {
      gate.admit("r1", "ae-a8n");
    } catch (error) {
      expect((error as RouteAdmissionError).reason).toContain("containment");
    }
  });

  it("admits fake-host routes (containment not applicable)", () => {
    const gate = RouteGate.bundled();
    const admitted = gate.admit("runner-fake-host", "ae-a8n");
    expect(admitted.route.id).toBe("runner-fake-host");
    expect(admitted.containment.verdict).toBe("not-applicable");
  });

  it("cannot clear unknown residuals by recording a later local success", () => {
    const gate = RouteGate.bundled();
    const id = "runner-fake-host";
    gate.admit(id, "ae-a8n");
    gate.recordClosure(id, "unknown");
    expect(gate.quarantined).toContain("residual=unknown");
    expect(() => gate.admit(id, "ae-a8n")).toThrow(/quarantined/);
    gate.recordClosure(id, "zero");
    expect(gate).not.toHaveProperty("reconcile");
    expect(() => gate.admit(id, "ae-a8n")).toThrow(/quarantined/);
  });

  it("does not quarantine on zero residuals", () => {
    const gate = new RouteGate(
      recordWith([{ ...BASE_ROUTE, backend: "fake-host" }]),
      "darwin",
    );
    gate.recordClosure("r1", "zero");
    expect(gate.quarantined).toBeUndefined();
  });
});

describe("assessContainment", () => {
  it("macOS host-native GUI: process-group and none are unproven", () => {
    expect(assessContainment("darwin", "native-raw", "process-group").verdict).toBe(
      "unproven",
    );
    expect(assessContainment("darwin", "cua-driver", "none").verdict).toBe("unproven");
  });

  it("platform mechanisms are candidates, not evidence of enforcement", () => {
    expect(assessContainment("linux", "ae-bridge", "cgroup-v2").verdict).toBe("candidate");
    expect(assessContainment("win32", "ae-bridge", "job-object").verdict).toBe("candidate");
    expect(assessContainment("darwin", "ae-bridge", "cgroup-v2").verdict).toBe("unproven");
  });

  it("fake host needs no containment", () => {
    expect(assessContainment("darwin", "fake-host", "none").verdict).toBe(
      "not-applicable",
    );
  });
});

describe("shipped debug-routes.json", () => {
  const record = loadRouteRecord(join(ROOT, ".config", "debug-routes.json"));

  it("parses and contains the ledger routes", () => {
    const ids = record.routes.map((route) => route.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "runner-fake-host",
        "ae-bridge-real-host",
        "cua-driver-semantic",
        "native-raw-poc",
        "isolated-session-orchestrator",
        "inprocess-proof",
      ]),
    );
  });

  it("every real-host route is refused on darwin — qualification is honestly absent", () => {
    for (const route of record.routes) {
      if (route.backend === "fake-host") {
        continue;
      }
      const admission = admitRoute(record, "darwin", route.id, route.owner);
      expect(admission.admit).toBe(false);
    }
  });

  it("the bundled gate refuses every real-host route before launch", () => {
    const gate = RouteGate.bundled();
    for (const id of [
      "ae-bridge-real-host",
      "cua-driver-semantic",
      "native-raw-poc",
      "isolated-session-orchestrator",
      "inprocess-proof",
      "does-not-exist",
    ]) {
      expect(() => gate.admit(id, "ae-a8n")).toThrow(RouteAdmissionError);
    }
  });
});
