import { connectOracleTarget, OracleAdmissionError } from "../admission.mjs";

const RUN_MS = 300_000;
const CLEAR_MS = 30_000;
const PROBE_MS = 60_000;
const COMMON = ["launch", "project", "project.createComp", "observe", "close"];
const B_OPERATIONS = ["u4.execProbe", "u4.slowComp", "pendingRequests", "version"];
const IDS = ["generation", "leaseId", "reservationId", "stopReservationId"];

export const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;

function refuse(reason) {
  return new OracleAdmissionError(`U4 managed execution refused: ${reason}`);
}

function remaining(deadline, label) {
  const ms = deadline - monotonicMs();
  if (!(ms > 0)) throw refuse(`${label} deadline expired`);
  return ms;
}

// This bounds the controller's receipt, not the target's execution.
async function before(deadline, label, action) {
  const ms = remaining(deadline, label);
  let timer;
  try {
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(refuse(`${label} deadline expired`)), ms);
    });
    const result = await Promise.race([expired, action(remaining(deadline, label))]);
    remaining(deadline, label);
    return result;
  } catch (error) {
    remaining(deadline, label);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function deadlines() {
  const terminateAt = monotonicMs() + RUN_MS;
  return { terminateAt, clearAt: terminateAt + CLEAR_MS };
}

function sameScope(actual, expected) {
  const entries = Object.entries(expected);
  return actual !== null && actual !== undefined && Object.keys(actual).length === entries.length &&
    entries.every(([key, value]) => Object.hasOwn(actual, key) && (
      key !== "operations" ? actual[key] === value :
        Array.isArray(actual.operations) && actual.operations.length === value.length &&
        value.every((operation, index) => actual.operations[index] === operation)
    ));
}

function id(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

function matches(proof, binding) {
  return sameScope(proof?.scope, binding.scope) && IDS.every((key) => proof[key] === binding[key]);
}

export class U4OperationError extends Error {
  constructor(operation, requestId, cause) {
    super(`${operation} failed: ${cause?.message ?? cause}`, { cause });
    this.name = "U4OperationError";
    this.requestId = requestId;
  }
}

/**
 * The manager atomically rechecks the binding, operation, and deadline at
 * dispatch. `readback` and `reconcile` report independent state, not
 * echoes synthesized from the request. `acquire` reserves a fail-closed
 * slot even when its acknowledgement is lost; only verified closure may
 * release it. `pendingRequests` only reads the public driver's ledger;
 * it may not send a script. `quarantine` never sends a host operation.
 */
class U4Leg {
  #target;
  #prior;
  #binding;
  #reservation;
  #driverEpoch;
  #quitConfirmed = false;
  #closed = false;
  #quarantined = false;

  constructor(target, fields, bounds, prior) {
    this.#target = target;
    this.#prior = prior;
    const operations = fields.leg === "A" ?
      [...COMMON, "project.info", ...(fields.hostScriptPath === null ? [] : B_OPERATIONS)] :
      [...COMMON];
    this.scope = Object.freeze({
      ...fields,
      platform: "darwin",
      operations: Object.freeze(operations),
      ...bounds,
    });
  }

  get binding() { return this.#binding; }
  get closed() { return this.#closed; }
  get driverEpoch() { return this.#driverEpoch; }

  async acquire() {
    const { scope } = this;
    const reservation = await before(scope.terminateAt, "acquire", () => this.#target.acquire(scope));
    if (!sameScope(reservation?.scope, scope) ||
        !IDS.every((key) => id(reservation[key]) && reservation[key] !== this.#prior?.[key])) {
      throw refuse("invalid or stale reservation");
    }
    this.#reservation = Object.freeze(Object.fromEntries(IDS.map((key) => [key, reservation[key]])));
    const binding = Object.freeze({ scope, ...this.#reservation });
    const lease = await before(scope.terminateAt, "inherit", () =>
      this.#target.inherit(scope, this.#reservation));
    if (!matches(lease, binding)) {
      throw refuse("invalid or stale lease handoff");
    }
    this.#binding = binding;
  }

  async check(deadline = this.scope.terminateAt) {
    if (!this.#binding || this.#closed || this.#quarantined) throw refuse("no live lease");
    deadline = Math.min(deadline, this.scope.terminateAt);
    const proof = await before(deadline, "readback", (remainingMs) =>
      this.#target.readback(this.scope, this.#binding, { deadline, remainingMs }));
    if (!matches(proof, this.#binding) || proof.independent !== true || proof.qualified !== true ||
        proof.independentStopArmed !== true || proof.handoffConsumed !== true || proof.live !== true ||
        (this.#driverEpoch !== undefined && proof.driverEpoch !== this.#driverEpoch)) {
      throw refuse("live authority, scope, or independent stop not proven");
    }
  }

  async execute(operation, args, cutoff = this.scope.terminateAt) {
    if (operation === "observe" || !this.scope.operations.includes(operation)) {
      throw refuse(`operation ${operation} not allowed`);
    }
    const deadline = Math.min(cutoff, this.scope.terminateAt);
    await this.check(deadline);
    const driverEpoch = this.#driverEpoch;
    const result = await before(deadline, operation, (remainingMs) =>
      this.#target.execute({
        ...this.#binding,
        ...(driverEpoch === undefined ? {} : { driverEpoch }),
        operation, deadline, remainingMs, args,
      }));
    if (!matches(result, this.#binding) || result.operation !== operation ||
        (driverEpoch !== undefined && result.driverEpoch !== driverEpoch) ||
        Object.hasOwn(result, "value") === Object.hasOwn(result, "error")) {
      throw refuse(`unbound ${operation} response`);
    }
    if (Object.hasOwn(result, "error")) {
      throw new U4OperationError(operation, result.requestId, result.error);
    }
    if (operation === "launch") {
      if (!id(result.driverEpoch) || result.value?.ownership !== "owned" ||
          result.driverEpoch === this.#prior?.driverEpoch) {
        throw refuse("launch did not establish an owned driver epoch");
      }
      this.#driverEpoch = result.driverEpoch;
    }
    if (operation === "close") this.#quitConfirmed = result.value?.quit === true;
    return result.value;
  }

  async observe(label, cutoff = this.scope.terminateAt) {
    const deadline = Math.min(cutoff, this.scope.terminateAt, monotonicMs() + PROBE_MS);
    await this.check(deadline);
    const observation = await before(deadline, label, (remainingMs) =>
      this.#target.observe({
        ...this.#binding, driverEpoch: this.#driverEpoch, operation: "observe", label, deadline, remainingMs,
      }));
    const snapshot = observation?.snapshot;
    if (!matches(observation, this.#binding) || observation.label !== label ||
        observation.driverEpoch !== this.#driverEpoch || observation.independent !== true ||
        !Array.isArray(snapshot?.items) || snapshot.numItems !== snapshot.items.length ||
        typeof snapshot.file !== "string" || !Number.isFinite(snapshot.capturedAtMs) ||
        !Number.isFinite(snapshot.receivedAtMs)) {
      throw refuse("independent observation not proven");
    }
    return snapshot;
  }

  async reconcile() {
    if (!this.#quitConfirmed || this.#closed || this.#quarantined) throw refuse("quit not confirmed");
    const proof = await before(this.scope.clearAt, "reconcile", (remainingMs) =>
      this.#target.reconcile({ ...this.#binding, driverEpoch: this.#driverEpoch, remainingMs }));
    if (!matches(proof, this.#binding) || proof.driverEpoch !== this.#driverEpoch || proof.residual !== "zero" ||
        proof.protectedUnchanged !== true || proof.independent !== true || proof.leaseReleased !== true) {
      throw refuse("independent closure not proven");
    }
    this.#closed = true;
    return proof;
  }

  async quarantine() {
    if (this.#closed || this.#quarantined) return;
    this.#quarantined = true;
    const notice = {
      scope: this.scope,
      ...this.#reservation,
      ...this.#binding,
    };
    if (monotonicMs() >= this.scope.clearAt) {
      // The target still holds the reservation if the notice is lost.
      void Promise.resolve().then(() => this.#target.quarantine(notice)).catch(() => {});
      return;
    }
    await before(this.scope.clearAt, "quarantine", () => this.#target.quarantine(notice));
  }
}

export async function connectU4() {
  const firstBounds = deadlines();
  const target = await before(firstBounds.terminateAt, "target connection", connectOracleTarget);
  if (target === null || target === undefined ||
      !["acquire", "inherit", "readback", "execute", "observe", "reconcile", "quarantine"]
        .every((method) => typeof target[method] === "function")) {
    throw new OracleAdmissionError("oracle qualification refused: target manager not connected");
  }
  let first;
  let issuedC = false;
  return (fields) => {
    if (fields.leg === "A" && first === undefined) {
      first = new U4Leg(target, fields, firstBounds);
      return first;
    }
    if (fields.leg !== "C" || !first?.closed || issuedC) throw refuse("no closed A leg for re-entry");
    issuedC = true;
    return new U4Leg(target, fields, deadlines(), { ...first.binding, driverEpoch: first.driverEpoch });
  };
}
