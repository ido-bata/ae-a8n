/**
 * Operation contract resolution (#507, resilient-operation-control §3.2):
 * every dispatched method resolves to declared effect class, UNKNOWN
 * scope, candidate paths, oracle and permissions — undeclared methods
 * get the conservative default, never a guessed-safe one.
 */

import { describe, expect, it } from "vitest";

import {
  BUILTIN_OPERATION_PATHS,
  operationContract,
  unknownContinuationFor,
} from "../../src/operations/contract.js";
import { BUILTIN_HOST_METHODS } from "../../src/api/capabilities.js";

describe("operationContract", () => {
  it("resolves read-only built-ins to target scope with the result as oracle", () => {
    const contract = operationContract("app.info");
    expect(contract.effectClass).toBe("read-only");
    expect(contract.effectScope).toBe("target");
    expect(contract.capabilityId).toBe("ae.operation.app.version-info");
    expect(contract.candidatePaths).toEqual(BUILTIN_OPERATION_PATHS);
    expect(contract.resultOracle).not.toBeNull();
  });

  it("scopes mutations by blast radius", () => {
    // A parameter write only touches its target object.
    expect(operationContract("effect.setParameter").effectScope).toBe("target");
    // Project/session lifecycle can leave session state inconsistent.
    expect(operationContract("project.open").effectScope).toBe("session");
    expect(operationContract("app.quit").effectScope).toBe("session");
    // Render output is a shared resource outside the session.
    expect(operationContract("comp.renderFrame").effectScope).toBe("shared-resource");
  });

  it("gives undeclared and extension methods the conservative default", () => {
    const contract = operationContract("extension.call");
    expect(contract.effectClass).toBe("unknown-side-effect");
    expect(contract.effectScope).toBe("session");
    expect(contract.capabilityId).toBeNull();
    expect(contract.candidatePaths).toEqual([]);
    expect(contract.resultOracle).toBeNull();
  });

  it("covers every declared built-in host method", () => {
    for (const method of BUILTIN_HOST_METHODS) {
      const contract = operationContract(method);
      expect(contract.capabilityId, method).not.toBeNull();
      expect(contract.candidatePaths.length, method).toBeGreaterThan(0);
    }
  });
});

describe("unknownContinuationFor (#507)", () => {
  it("maps each effect scope to its typed verdict", () => {
    expect(unknownContinuationFor("target")).toBe("allow-same-target-reads");
    expect(unknownContinuationFor("session")).toBe("hold-session-mutations");
    expect(unknownContinuationFor("shared-resource")).toBe(
      "hold-shared-resource-operations",
    );
  });
});
