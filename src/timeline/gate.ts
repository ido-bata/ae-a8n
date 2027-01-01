/**
 * The A-SAFETY gate for timeline mutations (#364,
 * `docs/gui-supervision-safety-gates.md` +
 * `specs/workspace-editing.md` §5/§13).
 *
 * Timeline scrub, row selection and keyframe navigation are all
 * `mutate-gui` acts delivered as real mouse input. The audit cleared
 * exactly one GUI mutation — the macOS `ae-a8n ui.alert` press — and the
 * workspace spec keeps every `mutate-gui` op behind the lease+audit+gate
 * chain pending A-SAFETY clearance.
 *
 * This function is the single flip point: when the audit clears a
 * timeline mutation class, the permit is added here — not ad-hoc at call
 * sites. The controller additionally refuses on its own when no gate is
 * wired at all, so constructing `TimelineController` directly cannot
 * bypass this policy by omission. The observe surface (pane rows, DOM
 * readback) is gate-independent by design.
 */

import type { TimelineMutationGate, TimelineOperation } from "./controller.js";

/**
 * Ops the 2026-12-03 A-SAFETY disposition permits. `scrub` only: its
 * postcondition oracle (`comp.time` within ±1 frame) is the exact
 * signal the real-host evidence moved — session/hid-tap CGEvent drags
 * landed comp.time in both the manual channel matrix
 * (`docs/evidence/realhost-2026-12-02/timeline-channel-matrix-509-manual.json`)
 * and the automated calibrate run
 * (`docs/evidence/realhost-2026-12-02/timeline-calibrate-509-auto.json`,
 * outcome `calibrated`). `calibrate-ruler`, `select-row` and
 * `navigate-keyframe` stay refused: calibration probes are exploratory
 * cursor motion beyond a single aimed scrub act, and the selection /
 * keyframe DOM oracles have no real-host verification yet (#603).
 */
const PERMITTED_OPS: ReadonlySet<TimelineOperation> = new Set(["scrub"]);

/**
 * The production mutation gate for timeline ops. Permits `scrub` under
 * the scoped A-SAFETY disposition recorded in
 * `docs/gui-supervision-safety-gates.md` (timeline mutation section);
 * every other op refuses with the audit citation so the reason stays
 * traceable.
 */
export function timelineMutationGate(): TimelineMutationGate {
  return (op) => {
    if (PERMITTED_OPS.has(op)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        `timeline ${op} remains a mutate-gui class the A-SAFETY audit ` +
        "(docs/gui-supervision-safety-gates.md, timeline mutation section) " +
        "has not cleared: only scrub was permitted by the 2026-12-03 " +
        "disposition; calibrate-ruler/select-row/navigate-keyframe await " +
        "real-host verification of their probe volume and DOM oracles " +
        "(spec §11, issue #603)",
    };
  };
}
