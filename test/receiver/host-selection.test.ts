/**
 * `assertHostSelection` admission routing (#734).
 *
 * The in-AE receiver never spawns a host process, so its named selections
 * must NOT go through `assertBuiltinHostAdmission` — the guard that
 * refuses unqualified macOS/Windows host launches. Every other builtin
 * selection keeps the guard. The admission spy is the observable: the
 * receiver transport's own heartbeat/pin/artestation checks are the real
 * boundary, exercised in test/receiver/*.
 */

import { describe, expect, it, vi } from "vitest";

const admissionSpy = vi.hoisted(() => vi.fn());

vi.mock("../../src/admission/gate.js", async (original) => ({
  ...await original<object>(),
  assertBuiltinHostAdmission: (...args: unknown[]) => {
    admissionSpy(...args);
  },
}));

import { assertHostSelection } from "../../src/api/lifecycle/launch.js";
import { InAeReceiverTransport } from "../../src/driver/receiver/transport.js";

describe("assertHostSelection", () => {
  it("exempts both in-AE receiver selection forms from builtin-host admission", () => {
    admissionSpy.mockClear();
    assertHostSelection("in-ae-receiver");
    assertHostSelection({ kind: "in-ae-receiver" });
    assertHostSelection({
      kind: "in-ae-receiver",
      instance: "receiver-1",
      aeVersion: "26.5",
      pluginArtifact: "/tmp/A8NReceiver.artifact.json",
    });
    // A constructed transport instance was already exempt; keep it so.
    assertHostSelection(new InAeReceiverTransport());
    expect(admissionSpy).not.toHaveBeenCalled();
  });

  it("still gates every host-launching selection", () => {
    admissionSpy.mockClear();
    assertHostSelection(undefined);
    assertHostSelection("in-ae-dispatcher");
    assertHostSelection({ kind: "in-ae-dispatcher", channelDir: "/tmp/ch" });
    expect(admissionSpy).toHaveBeenCalledTimes(3);
  });
});
