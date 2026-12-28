/**
 * U4 oracle judgment — pure diff/verdict logic over two project
 * snapshots produced by `runProbe`. No I/O, no AE, no bridge: every
 * refusal the audit requires (missing evidence, stale generation,
 * same-name different target, duplicates) is decided here so it can be
 * unit-tested without a host.
 */

/**
 * Identity of a project item for diffing. Names are not assumed unique
 * in general — `assertUnambiguous` refuses snapshots where the name
 * under test collides, which is what makes name-keyed diffing sound for
 * the scenario's uniquely-named disposable comps.
 */
const keyOf = (item) => `${item.t}${item.n}`;

/**
 * Items present in `after` whose (type,name) key was absent in
 * `before`, and vice versa. Attributes are NOT part of the key: a
 * same-name item whose width/height/duration changed shows up as
 * removed+added, which the caller judges as a target mutation.
 */
export function diffSnapshots(before, after) {
  const beforeKeys = new Set(before.items.map(keyOf));
  const afterKeys = new Set(after.items.map(keyOf));
  return {
    added: after.items.filter((item) => !beforeKeys.has(keyOf(item))),
    removed: before.items.filter((item) => !afterKeys.has(keyOf(item))),
  };
}

/**
 * Refuses when `name` does not identify exactly one item in a snapshot:
 * zero occurrences is "absent" (fine for a before-state), more than one
 * is ambiguous — same-name different targets cannot be told apart, so
 * the snapshot cannot support a success verdict.
 */
export function nameAmbiguity(snapshot, name) {
  const matches = snapshot.items.filter((item) => item.n === name);
  return matches.length > 1 ? matches.length : 0;
}

/**
 * Judges whether `after` shows exactly the expected disposable-comp
 * addition relative to `before`, and nothing else.
 *
 * `expected` = `{ name, typeName?, width?, height?, duration?, frameRate? }`.
 * `priorSnapshots` are earlier snapshots of the same run: the expected
 * name must be absent from all of them, so an item created by an older
 * generation (a stale leftover matching the name pattern) cannot be
 * adopted as this operation's effect.
 *
 * Returns `{ verdict: "ok" | "refused", reasons: string[], added }`.
 * Success requires ALL of:
 *  - the expected name is absent from `before` and every prior snapshot
 *    (no stale generation, no pre-existing same-name target)
 *  - the name is unambiguous (count === 1) in `after`
 *  - exactly one added item, it is the expected name, and its recorded
 *    attributes match every attribute the expectation pins down
 *  - zero removed items and zero other additions (no collateral mutation
 *    the oracle did not ask for and cannot explain)
 *  - both snapshots describe the same project file and `after` is
 *    strictly newer than `before` (no cross-project or stale diff).
 *    Note the check is only as strong as the recorded `file`: an
 *    unsaved project reports `""` on both sides, so equality is
 *    vacuous there — callers must treat empty-file runs as having no
 *    project-file identity evidence (the U4 scenario discloses this in
 *    `observationLimits`).
 *
 * Known limit, stated for the evidence record: an item deleted and
 * re-created with identical type, name and attributes inside the
 * observation window is indistinguishable from no mutation. The
 * scenario binds identity through run-unique names, pinned attributes,
 * prior-snapshot absence and dispatch-count evidence recorded by the
 * caller — the judge alone cannot prove execution count.
 */
export function judgeExpectedAddition({ before, after, priorSnapshots = [], expected }) {
  const reasons = [];
  const { added, removed } = diffSnapshots(before, after);

  // Target identity and observation order: a diff across two different
  // projects, or against a snapshot that is not newer, cannot attribute
  // the change to this operation's generation.
  if (before.file !== after.file) {
    reasons.push(`project file identity changed: "${before.file}" -> "${after.file}"`);
  }
  // Only positive host timestamps carry ordering information; 0/absent
  // means "unknown" and is not a contradiction.
  if (
    typeof before.capturedAtMs === "number" &&
    typeof after.capturedAtMs === "number" &&
    before.capturedAtMs > 0 &&
    after.capturedAtMs > 0 &&
    after.capturedAtMs <= before.capturedAtMs
  ) {
    reasons.push("after snapshot is not newer than before (stale observation)");
  }

  if (nameAmbiguity(after, expected.name) > 0) {
    reasons.push(`name "${expected.name}" is ambiguous in after-state`);
  }
  if (before.items.some((item) => item.n === expected.name)) {
    reasons.push(`name "${expected.name}" already present in before-state`);
  }
  for (const [index, prior] of priorSnapshots.entries()) {
    if (prior.items.some((item) => item.n === expected.name)) {
      reasons.push(`name "${expected.name}" present in prior snapshot ${index} (stale generation)`);
    }
  }

  const matches = added.filter((item) => item.n === expected.name);
  if (matches.length === 0) {
    reasons.push(`expected item "${expected.name}" was not added`);
  } else if (matches.length > 1) {
    reasons.push(`expected item "${expected.name}" added ${matches.length} times (duplicate)`);
  } else {
    const item = matches[0];
    if (expected.typeName !== undefined && item.t !== expected.typeName) {
      reasons.push(`added item type "${item.t}" !== expected "${expected.typeName}"`);
    }
    // `kind` is the locale-free class the probe derived via
    // `instanceof CompItem`; prefer it over the localized typeName.
    if (expected.kind !== undefined && item.k !== expected.kind) {
      reasons.push(`added item kind "${item.k}" !== expected "${expected.kind}"`);
    }
    for (const field of ["w", "h", "d", "fps"]) {
      const want = expected[{ w: "width", h: "height", d: "duration", fps: "frameRate" }[field]];
      // A pinned attribute the probe did not record is missing evidence,
      // not a match — refuse rather than adopt an unverified claim.
      if (want !== undefined && item[field] !== want) {
        reasons.push(`added item ${field}=${item[field]} !== expected ${want}`);
      }
    }
  }

  const unexpected = added.filter((item) => item.n !== expected.name);
  if (unexpected.length > 0) {
    reasons.push(
      `${unexpected.length} unexpected addition(s): ${unexpected.map((i) => `${i.t}:${i.n}`).join(", ")}`,
    );
  }
  if (removed.length > 0) {
    reasons.push(
      `${removed.length} unexpected removal(s): ${removed.map((i) => `${i.t}:${i.n}`).join(", ")}`,
    );
  }

  return {
    verdict: reasons.length === 0 ? "ok" : "refused",
    reasons,
    added: matches,
  };
}
