# Source-native coordination (#379)

Use after the native route and session checks. GitHub and sync keep their existing
delivery paths. For the read-only plan, from the repo root feed a fresh JSON
snapshot on stdin to `node skills/github-delivery/scripts/coordination.mts`.
See `checks/structure/coordination.test.mts` at the same revision for executable examples.
A candidate result never grants merge permission. Missing evidence stops landing.
Capture the release controller's nonnegative integer freeze counter as
`generation` when gathering evidence and again as `observedGeneration`
under the coordinator lock. Advance it on every freeze and thaw. Missing or
different counters stop admission. The caller holds the lock through handoff.

## Stack and queue

1. Derive one bottom-first chain from canonical ticket dependencies. Split forks
   into separate chains and wait on extra dependencies. Bind each ticket
   to its assignment before editing. Read `src pr stack view N` and
   `src pr view N --json headRefName,headRefOid,baseRefName,baseRefOid,mergeable`.
   Compare observed refs to the expected predecessor, or to the release trunk
   after predecessor landing. Never infer a new dependency from observed refs.
2. Supply mode native, release, frozen, kind stack and lanes. Each lane carries
   repo, branch, base, baseOid, head, issue and session. Capture the same seven
   fields separately as reviewed and tested. Supply session null for a numeric
   human ticket or the verified assignment receipt id for `agent/<id>/<issue>`.
   Check worker actions with the session adapter before handoff. Never reuse a
   grant for a second ticket. Map only MERGEABLE to true. Set required and upToDate
   from `src ci rule list`, and checks to success only on all current required
   checks. Set reviewFence true only for enforced review invalidation on head
   changes. On sync, invalidate affected (base, head) tuples and repeat CI and
   review there. On conflict, wait for sync to stop, reclaim the upper session,
   fetch both tips, merge the predecessor locally, resolve and push normally.
   No rebase or force push. On collapse re-read retarget and both parents.
3. Queue only independent bottom tickets with all dependencies landed. Transfer
   exclusive write ownership from worker to coordinator. No Factory auto-fix,
   worker edits or stack updates while queued. Require merge-only policy and
   enforced current gates including review invalidation on head changes.
   `src pr queue add N --merge` lacks an expected-head fence. When automatic
   refresh could bypass independently required review, keep the ticket manual
   and use a separately authorized exact-head merge after rechecking the base.
   Never queue main or a release PR. Before freeze, stop intake, remove pending
   entries with `src pr queue remove N`, verify empty queue, settle in-flight
   merges and re-read release SHA before sealing. Unknown freeze blocks intake.
4. Use `src watch pr N --exit-status` for queued landing. Verify merge parents
   [previous release tip, tested head] on the canonical repo. Re-read linked
   issues and close completed ones explicitly if still open. Reconcile the
   next lane against the new trunk before allowing it to land.

## Paired contracts

Prefer one Source monorepo context for coupled provider/consumer changes.
Keep independent releases separate. Check access per member and agent profile,
use secret-free root CI and verify every private checkout. Never expose member
secrets to shared jobs. Create parts via `src monorepo pr create` only after
confirming both target integration branches. Record `src monorepo pr view N
--json parts,state,mayMerge`, per-member tips, root workflow SHA, run ID,
and exact ordered member refs tested. Re-read on any movement. Root SHA or
mayMerge alone cannot identify a passing pair.

For kind pair supply root and testedRoot workflow SHAs, members in expected
order, parts (seven-field ref, allowed, state, tip, readable, frozen and
for merged parts mergeOid and ordered parents), tested refs and result.
Read allowed from the member authorization decision and frozen from that
member's controller. Bind each open part to its own mayMerge, mergeable
and refusal from the same read-back. Require explicit approval to proceed.
Only the designated maintainer coordinator can integrate or retry. After a partial failure
confirm immutable first-parent and second-parent evidence per landed member,
repair the remaining cause and verify the combined contract again before retry.
Stop on any drift. Keep release-to-main authorization separate for each repo.
The planner supports a common release branch name only.

## Trusted coordinator

Run the installed code in the trusted coordinator environment with a private
operator ledger outside the checkout. The controller owns that directory,
including guard logs, and supplies a verified, independent review from its own
channel. Worker input cannot serve as a ledger. Review identity and the
assignment are trusted controller inputs, not inferred from the Source login.
Do not run from untrusted code or pass a worker token. All release writers
and freeze controllers must honor the same directory's `integration.lock`.
Hold exclusive remote write authority throughout. Without that fence, decline
landing because Source does not offer an expected-base condition.

Only unbound isolated fixtures may use the standalone ticket or member adapter.
For a managed ticket always use profile.mts land with the verified proof.
From the unbound target clone run `node <installed>/landing.mts --apply <absolute-ledger>`
or import `land(path)`. Follow the fixture in `checks/native/landing.test.mts`.
The Ticket JSON includes native mode, repo, release, PR and issue numbers,
branch, session, worker, maintainer coordinator login, writer none, frozen
false, generation, baseOid, head, required check names and dependencies.
Populate dependencies from canonical issue edges as issue, pr and mergeOid.
Fetch the base first to prove ancestry. The review binds repo, pr, head,
baseOid, generation, reviewer, decision approve and summary. Record a fresh
successful `guard check --base <baseOid>` on the exact head as guard with
baseOid, head, result passed and absolute log. The command checks a private
native repo, authenticated admin, queue drain, Source PR and required checks,
actual approvals and one open linked issue. It uses an exact-head merge
commit even when the planner proposes queueing. Confirm both parents before
issue closure. On transport failure inspect the PR, release tip and issue
before resuming. A merged PR cannot re-enter this path.

Use `--pair` or `landPair(path)` from the monorepo root only with
exclusive control of all members. Supply the Pair fields in the adapter.
Each part is a ticket with its checkout folder. A paired change with no
individual ticket uses issue zero and an update- prefixed branch. An empty
required list is confined to paired members without a branch rule and
requires explicitly adopting the shared root gate. Root review binds the
workflow SHA and run ID to ordered member pins captured during that run.
Source run metadata alone cannot reconstruct those pins. Match latest PR
run, root job, protection and current parts before dispatch. A partial
receipt must have a verified merge SHA and both parents for every landed
member. Only a recognized partial state can request native retry. Never
rerun a global merge on an ambiguous response.

## Coordinator trial, 2026-12-28 UTC

[Ticket 9](https://source.tanstack.com/@rebuildup/native-stack-379/pull/9)
passed independent review, local guard and contract/verify. One invocation
integrated 4df0550fcf30531fcee3b6e64db5aad7700f0c5b over
a282ecfbdb1b7ba51a41d0bfa55dbf51f2a03951 into release-0-1-0 and verified
f4710c7eab0f8484568f57fc663e5cef290b8c8e with those exact parents in
base-first order. Issue 8 closed without a separate operator command.

After the approval control below, a controlled interruption used the
supported single-member exact-head merge only after independent review,
both member guards, member checks and the latest shared pair/verify passed.
API landed as acc748c13ee366628a7742d5d98e5cf2006b0385 over
c1d8d32e8d3cd6b081e78f28fcad1be53aa8ce7d with the reviewed API head.
Web stayed at acc549f0c0446bd92628a6e0a1a7cd018b35226e. The root remained
open and the API part reported merged with mergeState pending and null
mergeOid. The coordinator rejected this real partial result before any
second write. Native batch failure and successful retry remain unproven.
The partially_merged response in the unit test is synthetic. No retry
savings claimed. No standalone member merge is exposed by the adapter.

## Private trial, 2026-12-28 UTC

[Stack](https://source.tanstack.com/@rebuildup/native-stack-379/pull/4)
on release-0-1-0 with required contract/verify, up-to-date and skipped checks
disallowed. Q #3 and R #4 linked to issues 1 and 2.

- Q push 7238f7f77b6240fa33248e98382d8bbb91337394 triggered R sync
  d7c3546205520cdb3ee613d816521a5a2a6f133d at 02:46:56 with parents
  ab4d45e3eba33bed505014d1e0ea06466df75bd1 and Q. R CI began 2s after Q CI.
  Local manual control from those parents used one explicit merge, tree diff
  zero. Source required zero upper merges or pushes by the worker.
- Q d9ad74603e6f11280f07b1a694e1e9cba69f7efc produced CONFLICTING with
  R unchanged. One resolution push 8e5c2381b9d5f07ba52e236fe9f810be27fe4c79.
  Q landed 3adf630f4bb8c337aa5f352933e9ee2bb10268f8. R automatically retargeted
  and merged those two commits into b11751a1e472bcf0cb248cae5d86719cfff8a1bf.
  Fresh CI passed in 10s. R landed 2ec6a81e900bef5a053e2c380312456df16c8a1e.
  Both issues remained open on this nondefault trunk and were closed explicitly.
- [Queue](https://source.tanstack.com/@rebuildup/native-stack-379/pull/6)
  positions 1–3 were #5 checking, #6 and #7 waiting. #5 CI started 02:49:24
  for 0045e565fdd82a0541807f1038d301abe90812ad and landed at 02:49:33 as
  8a8cf9b5120563b30e1d75ab55b7babfd756ca29. #6 had green CI on
  57564d5f1527de3a6c28c68e41b765c7e925adfd. Source merged that tip with #5's
  landing into 3cb4b9badd83748f0676e0f615c8d1717f80cf9e, reran CI (7s) and
  landed a282ecfbdb1b7ba51a41d0bfa55dbf51f2a03951 at 02:49:44.
  #7 failed before and after refresh. Run 751a12c0-234e-d9f4-22d9-2d3328ab32b8
  failed at cef64aeb1f6ed7769de7d4d918f47ea4bb8e84cc. Queue empty, #7 open,
  release still at #6. No manual queue retries. This isolated stress test
  allowed pending/red entries, symbolic branch names and zero required approvals.
  Freeze and review fences were local tests only.
- [Pair](https://source.tanstack.com/@rebuildup/native-mono-379/ci/a890fa10-88dd-52d6-f27d-d170c23f60c5)
  #1 created two private PRs in one invocation. native-api-379 #1 at
  8b70f0f390e20ba6f89c626d4adfed1a04384c6b supplied v2. native-web-379 #1
  at 251eb6d3e4b3e1f2107acae411b59c9fc69526b4 still consumed v1. Root
  pair/verify compared contract.txt across both folders and failed in 22s.
  One web push to 14c5a2255be5097851bb461dc366553069ace402 triggered a
  [passing run](https://source.tanstack.com/@rebuildup/native-mono-379/ci/0dbb18d5-26f4-9265-1760-ca1674f0f229)
  in 10s at the same root bda28af903325a2bbd2f22b397e0d9239461398f.
  Both parts readable, mayMerge true even on failure, no member checks.
  Root and member secret lists empty under owner access. Restricted identities
  and secret isolation remain unverified. Both parts initially remained
  open until the controlled interruption above.
  No comparative wall-clock speed claim or changes to real memberships.

## Member isolation control, 2026-12-28 UTC

On the same two open heads above, a temporary one-approval rule with stale
dismissal on the disposable web release branch made `src ci checks 1`
refuse web. The root still reported mayMerge true. API reported true,
web false with a refusal requiring one more approval. Neither tip changed.
Removing the test rule restored the initial empty rule list and both parts
reported true again. This exercises one blocked member and recovery before
landing. It does not exercise a partially committed merge.

The trusted [member push](https://source.tanstack.com/@rebuildup/native-api-379/ci/cea42faf-de93-a78f-5fff-dbc48a6bf401)
at 9a2178fcfe151ed0238569c55ab15b62fbd8cc3f passed self checkout with
contract.txt present and no sibling web directory. The parallel foreign job
requested private native-stack-379 at a282ecfbdb1b7ba51a41d0bfa55dbf51f2a03951.
Source refused checkout before starting that job because the member lacked
checkoutReaders access. The initiating owner could read both repos. No
reader grant was added. This checks CI file access only. Restricted-person
and secret visibility tests require separate authorization.

[Stacks](https://source.tanstack.com/docs/pull-requests-stacks) ·
[Queue](https://source.tanstack.com/docs/merge-queue) ·
[Parts](https://source.tanstack.com/docs/monorepos/pull-requests) ·
[CI](https://source.tanstack.com/docs/monorepos/ci)
