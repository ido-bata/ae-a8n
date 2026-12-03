# Plan B delivery tasks and consumer gates

Authority: [goal](goal.md), [spec](spec.md), [plan](plan.md), [release acceptance](../release-acceptance/spec.md), ADR-0010 and the domain specs below. This file is the execution/dependency projection of those requirements, not a second product specification. Program [#337](https://github.com/ido-bata/ae-a8n/issues/337). Plan A delivery remains independent.

## Delivery graph

Each row is an independently reviewable task within the indicated existing ticket; reuse its already-open implementation PR or child ticket rather than create a second implementation. A task's local completion is not release acceptance.

| ID | Ticket / required change | Predecessor | Local acceptance |
| --- | --- | --- | --- |
| B01 | #603: product timeline locator, docktree/locale identity, stale handle re-resolution and segmented drag | existing #604 integration; #596 input authorization where applicable | unique owned target; geometry recalculated on layout/window change; ambiguous/foreign target refuses; partial input is indeterminate, never retried blindly |
| B02 | #603 / PR #600: clean automated calibration → scrub plus select/reorder oracle | B01 | public GUI path, comp.time within ±1 frame; selected layer/order matches independent readback; record failed/foreign-yield attempts; no scripting mutation substituted |
| B03 | #338 / #603: timeline mutation class disposition | B02 | safety audit records exact allowed class, scope and input channel; gate remains closed unless evidence satisfies current spec and ADR; no implicit global permission |
| B04 | #343 / #509: panel identity, real resize, size readback, target capture and restore | safety gate for actual mutation | two distinct requested sizes, measured geometry, original/derived capture metadata, restoration; foreign/ambiguous/stale/occluded/permission negative cases |
| B05 | #344 / #596: input/focus/cleanup and CEP composition versus OS IME | common target/authorization contract; B04 only where panel identity required | key/button release on abort, focus recheck, candidate/commit/cancel; CDP and OS input have independent results |
| B06 | #345 / #509: workspace W1 | B04 and applicable input gate | dock/float or regroup; menu identity + geometry, save/restore; XML read-only |
| B07 | #345 / #603: editing W2 | B03 for timeline; applicable input gate | scrub/selection/keyframe oracles as domain spec; no W1 real-host acceptance prerequisite for independent editing implementation |
| B08 | #345: remaining editing slices | applicable target/input gates only | each existing domain operation has distinct act/readback and failure proof; no silent removal of menu/dialog/window/comp/effect/queue/drag-drop scope |
| B09 | #346: capture/record/finalize/evidence index | B04 capture contract, A-RUNTIME artifact contract | GUI and render channels separate; correlation by run/session/request/operation; abort/finalize; no foreign capture leak |
| B10 | #511: public surface and consumer projection | corresponding B01–B09 local contract | published entrypoint/types, capability and allowed next action; no direct helper use in consumers |
| B11 | #436: fixed-candidate acceptance | applicable B tasks and scope fixed before freeze | existing G1–G7 and release-acceptance gates; evidence bound to candidate; macOS and Windows separately classified |

B01/B04/B05 observation and B09 schema work may run concurrently. B02/B03 are ordered; a gate refusal does not satisfy the positive oracle. No unrelated user application may be closed or manipulated to obtain evidence. An obstructed host blocks only that real-host lane. B08 includes all requirements of [workspace editing](../workspace-editing/spec.md); the rows above do not narrow the program.

## Consumer dependency contract

A published package version and an enabled, verified operation are distinct facts. A public but gated API may be used for contract/fake tests and unsupported diagnostics; it is not evidence of successful real GUI operation. Consumers must exact-pin a registry version containing the required contract before integration; no sibling links or private helpers in published paths.

| Capability slice | Domain contract | ae-devtools ticket | ae-test ticket |
| --- | --- | --- | --- |
| panel | [panel](../panel-interaction/spec.md), #343 | ido-bata/ae-devtools#436 | ido-bata/ae-test#152/#153 |
| input | [IME](../ime-input/spec.md), #344 | ido-bata/ae-devtools#437 | ido-bata/ae-test#154 |
| workspace W1 | [workspace](../workspace-editing/spec.md), #345 | ido-bata/ae-devtools#438 | ido-bata/ae-test#155 |
| editing W2 | same, #345/#603 | ido-bata/ae-devtools#438 | ido-bata/ae-test#156 |
| evidence | [evidence](../gui-evidence/spec.md), #346 | ido-bata/ae-devtools#439 | ido-bata/ae-test#157 |

For each row, integration of the corresponding contract does not depend on unrelated GUI slices. Positive real-host acceptance requires that operation's actual authorization and independent oracle on the tested OS/AE build. If unavailable, preserve explicit non-PASS; do not claim downstream support. Before freeze record registry version/tarball identity, API/capability, OS/AE build, gate disposition, candidate evidence link, downstream ticket and result for each claimed row. No invented version or all-platform claim.

## Release boundary

0.8.0 is the current development train (PR #613), not an approved release. Existing Plan A 0.7.0 claims remain scoped; no retroactive change. No freeze until release scope is explicit and the existing acceptance rules are met. Ticket checks are local/contract; comprehensive same-bytes acceptance belongs to the fixed candidate. Release-to-main and publication remain explicitly authorized.
