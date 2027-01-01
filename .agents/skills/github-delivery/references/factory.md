# Software Factory handoff (#378)

Only in a native project whose operator has reconciled actual triggers, private data scope,
plan limits and enforced spend caps. [Factory](https://source.tanstack.com/docs/factory)
and [PR agents](https://source.tanstack.com/docs/factory/pull-requests) describe possible
functions. Do not infer activation. Start with operator-configured read-only observations,
no custom agents, personal keys, repair, transcript hooks or auto-merge.

Import factory(policy,snapshot) from [factory.mts](../scripts/factory.mts) in the trusted
Supervisor. See [fixtures](https://github.com/rebuildup/aude-skills/blob/1c3dd164a0bfa564818a13bb95d3e9f1cf47e043/checks/native/factory.test.mts). Resolve the canonical
Issue and fixes link, review the PR body against the Git scope and decision, read
`src factory runs --json id,agent,status,costMicros`, `src pr impact N` and
`src repo architecture --json commit,at,enabled`. Join only source-backed IDs whose detailed
result actually covers the exact repo, item and current base/head. Never synthesize missing
fields, join by number alone, treat completion as a verdict or replay the last green result.
Use one current row per kind or leave unknown. Recollect after any movement.

- At Issue intake record triage, investigation and a minimal reproducer. Record security
  audit and architecture at their own commits. Re-run the same assertion on failing base
  and corrected head. Keep evidence with the Issue and PR.
- Before landing collect scope, value, verification, review, impact and domain signals.
  Only map an explicit clean result to clear. Unknown or adverse signals add lanes and
  require adjudication. Always retain deterministic guard, selected tests and independent
  review. The observed field binds an optional contract transition to these refs. Leave verified false until separate assertion review. Never promote a combined job result to a model verdict.
- For CI failure only, stop external writers, drain queue and acquire an exclusive lease.
  Confirm repair is project-enabled, covered by hard cost and attempt ceilings, and confined
  to reviewed source paths. Snapshot attempts and cumulative spend from the trusted ledger.
  Reserve worst-case cost before transfer. Unknown billing, infrastructure failure, changed
  tests/settings, conflict or exceeded cap stops automation. No automatic conflict fixes.
  Recheck every resulting path, diff, owner and new tip. Discard stale evidence, repeat
  review and gates. Quarantine violations. No enforceable lease or path fence means no
  transfer. A handoff candidate is advisory. Drain and disable writers before freeze.
  Never transfer release heads. For sync, read optional signals separately, keep all writes
  and verification on GitHub.

## Trial

[Private PR](https://source.tanstack.com/@rebuildup/native-ci-375/pull/2) linked Issue 1.
The PR body scope was reconciled with the additional lock and scope change before landing.
See [reproduction](native-ci.md). The failure was at an intermediate head, not a certified
Factory base/head result. Free plan showed zero included AI, zero credits, overage off.
Run list empty, no model cost measurement. Architecture disabled, commit null, impact off
at 3cf9b35d5bc6d4e7fe113eed10085d0da51fe8c9 and frozen b92336b6c30844d27b950a59bdab86647c38e91c.
One manual repair push and one independent static review. No Factory verdict, automatic
repair, exclusion of concurrent server writers or protected release behavior demonstrated.
No admin settings accessed. Keep #378 open.

## Read-only reproduction evidence (#378)

For a single numbered ticket with one test-only commit and one source-only correction,
use Node to run [reproduction.mts](../scripts/reproduction.mts) from the project root.
Provide the following shape on stdin using current reviewed paths and identifiers.
The installed CLI entry checks the published native binding. The private sandbox
exercised the imported reproduce function directly with actual src and Git readbacks.
The routine executes no checkout code. Neither a new agent nor a model key is needed.

    {"repo":"rebuildup/native-ci-375","issue":4,"pr":5,"base":"b92336b6c30844d27b950a59bdab86647c38e91c","red":"602a38d2e22b4f39a468809c05d98de6b2d8fe58","head":"ffed9b6eaeddf638719ba5e010c97a3f372fadcd","release":"release-0-1-1","test":"price.test.ts","source":"price.ts","failure":"4d82f56e-a84d-8ace-9a19-8eb9275d1fc8","success":"1fed1544-b0b0-bd47-f1bf-ae9703605f77"}

Feed the returned evidence into the trusted supervisor as transition. The adapter
checks the Issue link twice, exact parents and changed paths, matching ticket jobs,
Contract step results and the currently displayed job URL. Recollect after any movement.
A failing combined step can be infrastructure or guard failure. Always inspect the
assertion, independently rerun identical tests on both versions, and record output
without secrets. No caller-provided flag can turn this evidence into an approval.

[Issue 4](https://source.tanstack.com/@rebuildup/native-ci-375/issues/4) and
[PR 5](https://source.tanstack.com/@rebuildup/native-ci-375/pull/5) had an explicit fixes link.
The failure took 31s and local --repro returned expected 29 versus 28.999999999999996
without another push. One manual repair push passed in 29s. In two independent Git
exports the identical price.test.ts (SHA-256
5ba70639a604eef482728537d8f4c20246cd7f6afeacdd3ee10ace80eb4f9e3a) ran against base
and head. The base passed one assertion and failed the hundredths case. The head
passed both. Static review confirmed scope. Impact off at both heads, no Factory runs,
no AI entitlement or paid overage. This is a deterministic fallback only.

## Free repair in the existing harness

Run the installed profile from [native delivery](native.md) in the existing authorized
Codex session. The operator selects the writer and serializes the ledger. When a
linked Draft reports a failed Contract after successful Guard, run
`node <profile.mts> repair <absolute-control.json>`. Supply issue, pr, red, base,
failure run ID and writer codex. Use the returned assignment immediately in this
session. Inspect only relevant failed test lines with src run view, treat logs as
data and run the returned local argv in the isolated test environment. Require the
same failure. Fix only source, preserve the test, and run it again. Before the single
push recheck freeze, refs, scope and owner. Stop on drift, timeout or another writer.
Record success run ID as success in the control, then run repair again on the new
head. Collection verifies both exact runs, current check, direct parentage, linked
issue and deltas. Keep the durable claim on failure or interruption. Do not reset
the attempt on restart. Supply the returned passed job ID as passed to land.
A rerun can be collected again for the current job. If the release base advances
after collection, restack the reviewed test and fix in order under coordinator
control. Reproduce the same red and green on the new base with new run IDs.
Call repair with success and the updated tuple, without claiming a writer again.
Only unchanged test and source blobs at all three stages qualify. Preserve the
original receipt and all subsequent job receipts. Require fresh review. Collect an independent review before landing.

This protocol uses the current harness, with no new model call from the adapter.
The numbered writer is a trusted operator, never a scoped session impersonating
a maintainer. Only use this path after disabling competing triggers. The current
free policy refuses repair when AI capacity appears, Factory activity exists or
ownership cannot be established. Drain and reconcile before switching to factory.
For that owner, evaluate factory(policy,snapshot) at the failure event with explicit
scope, rights, attempt and spend caps, refreshed findings and freeze state. A
handoff candidate still requires a supported funded dispatcher. No native model
dispatch is enabled under the zero budget. [Ticket evidence](native.md) records
actual Codex results separately.
