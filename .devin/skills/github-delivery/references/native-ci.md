# Native CI and freeze (#375)

For a trusted private project, feed [workflows.mts](../scripts/workflows.mts) JSON on stdin via Node.
Start with a reviewed shared repo. Publish jobs(kit, test) output as jobs.ts there, then supply its full commit
as pin and regenerate verify.ts and freeze.ts in .source/workflows/. Example input shape:

    {"release":"release-1-2-0","shared":"org/steps","pin":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","trust":"private-isolated"}

Replace the example pin. Review every imported file, allow only this producer with
`src ci source add org/steps`, require commit pins, run `src ci update --pin`, inspect and commit
.source/src.lock and keep machine-specific tsconfig local. Compare the shared job to the reviewed template after
every change. Run `src ci plan` on each target base **before** requiring verify/ticket or
freeze/quality there. Compare those job names with live rules using protectedLane. A new
base missing the definition needs an explicit bootstrap decision. Never relax rules on failure.

## v0.21.0 release inputs

Use the signed CLI and Node described in [adoption](native.md). The first consumer
is a private single-suite Bun project. Its versioned producer is an example for
authorized readers, not a public dependency. The published skill includes the
generator and requires no private account for GitHub projects.

- [Guard release](https://github.com/rebuildup/guard/releases/tag/v0.3.0) at
  e1dfb499d50075887fca61eaa9f946225c48ce68. Pin SHA256SUMS to
  265eff32b1cbf0909b4790afccc58f4313f2d149e7a1580911d0d0bac16a49de. Verify the manifest against this pin before trusting the archive.
  Linux x64 archive SHA-256 072cae1d9c5fa12c58e7eec31f367b43b6318c3b9049ede961362eb952d2aed0.
  Windows x64 archive SHA-256 49687764b5e63776bc6939f1bbfbb0ee00287ed028a48873e30b93342698cf88.
- Use the 19 JSON rules from this tag's rules tree
  2e5ae90fd26f70e64415d116065f108088b773dd. Check git rev-parse v0.21.0:rules.
  This tree was already immutable in the adopted pre-publication commit
  675a9f60a3e2c67292720b684b4f633b29d77ffa. No download from a mutable
  release branch or from the generated skill is needed to build the tool bundle.
- Extract the verified Linux executable and gzip -n it as guard.gz. For the
  catalog include rules/, config.json with a required minimum of 19 rules,
  executable bin/oxlint 1.99.0 and bin/ast-grep 0.51.4. Generate SHA256SUMS
  in byte-sorted path order. Archive those four inputs with GNU tar sorted by
  name, numeric owner/group 0, mtime @0, gzip -n and split into 3900000-byte
  chunks. Recheck the checker hashes and the entire archive before use.
  The external checker hashes are fcacec8993d7335dd58a75caad1e9e22bd5b4cc4e381e1bfebe31453816a8224
  and 5ceda19837666c23f196d802402e17d13ce5b1bc9af3a9fb0d6e5cb8f96568b4 respectively.
- Generate jobs(kit, 'release.test.ts'), review both jobs and publish the
  producer before pinning the consumer. Use the input below only on the
  authorized private consumer. Other operators must publish their own
  reviewed extra checkout and producer, then regenerate the lock and compare
  the actual plan. No fallback to an earlier fixture or a missing binary.

```json
{
  "tools": "rebuildup/native-tools-375",
  "rev": "e1ad0c30dda319bcb9db92224936bb4d38508b11",
  "binary": "6b9dac050adb34db707a5c68969b22fda012e58c545f56d45c6c77d24690b244",
  "archive": "24b75236702eaca9dd79c1ad814a7f7acd4ee9e19ac33fbe2b2704facc2ee3ee",
  "catalog": "9141fcf3110ca076fef778e49a510d4b3793018d727b8e033597c45d1422e5f8"
}
```

Producer rebuildup/native-steps-375@1a44ba0bd81d0ff27f969c0fa1627ff68c844e2c,
module hash sha256:5ddc74d6fda5380c9418c3a37b622300aa5404a17ca4d17a240e7578c280ef97.
The protected controller gets this hash independently of the ticket. Bind the
exact release branch and require verify/ticket. Keep freeze/quality disabled
until the base has that workflow, its own protection and an approved release.
No ticket command authorizes main.

## Producer contract and historical evidence

In the trusted producer call jobs(kit, 'price.test.ts') from the generator. Publish the
returned jobs.ts and allow extra checkout only to the intended consumer. kit contains
tools (private owner/repo), rev (40 hex commit), and binary, archive and catalog
(SHA-256 hex). Check out that tools revision as ci-tools locally. Use deployment(kit)
as a shell program in a clean Linux checkout with NX_BASE, NX_HEAD and TANSTACK_SOURCE_SHA
set to the independently verified base, head and event SHA. Verify the reviewed shared
source and lock via src ci sync, src ci update --check and src ci plan. Compare every
trigger, job and command against generated output. Do this in isolation before allowing
the producer or executing a new pin. Reject paths outside the reviewed scope mapping,
or adopt a full fallback first. This adapter covers a single Bun suite and a Node
smoke file. It is not a general scope resolver.

For the historical pre-release experiment only, build with cargo build --locked --release on
Linux x86_64, gzip -n the executable. Pack the reviewed rules root, config with required
minimum 19 rules, bin/ast-grep, bin/oxlint and SHA256SUMS covering those files in
catalog.tar.gz. Split into ordered catalog.tar.gz.00 onward. Do not include personal
settings. Inspect all checker dependencies anew when the workload changes. This
manifest-free sandbox has no dependency graph for knip. No cached verdicts.

Private evidence, 2026-12-28, guard 0.2.0 candidate 678c68be9dcffa8c39cca77c320d19561b0a096e
from guard #185, aude catalog d12a2cfd8fbc87292f70d4118f7fc3edb95188fd,
ast-grep 0.51.4 and oxlint 1.99.0. The earlier probe accepted an unsupported workflow.
The corrected job requires a second index with a dynamic workflow to fail AG-CI-004
before checking the clean index. Do not infer success from the violation count alone.
An error diagnostic exits nonzero even with zero reported violations.

```json
{
  "tools": "rebuildup/native-tools-375",
  "rev": "33d420569d0bd9e353aab429d7009dd650a237a9",
  "archive": "39893f4d7f67c388fc683e8406057b0afd875b86c8449a756ecd93d8de5da5c3",
  "binary": "338255c5ea5ce484cde912c1ab9bc4a1602ec2222f9eac49e8ec1e311f1a54fa",
  "catalog": "0d4e6866ca755c71a1f46e99302e93ba5ca5945ffeb62d741b61d16f67c2f4aa"
}
```

[Failure](https://source.tanstack.com/@rebuildup/native-live-376/ci/dd891edd-a5b9-2258-3f95-bb81e5379a0a)
and [success](https://source.tanstack.com/@rebuildup/native-live-376/ci/e1f6c82c-514d-1946-fbde-8bec45c0a6c0)
matched WSL on the same binary, catalog, base cc2bcb99, red index c86d6de6 and
green index 39e8d311. Guard passed both with AG-CI-002 advisory for absent quality-profile.
The changed contract failed then passed. Local cold and repeat checks took 10.001 and
10.759 s. Corrupt digest expectations for archive, catalog or binary, missing oxlint
and stale event head failed locally. No hosted cache saving claimed. The branch
required a PR, current base, verify/ticket and resolved threads, skipped checks fail.
Zero required human approvals did not remove independent review.
Run `src ci run verify ticket --no-forge-cache` locally. Diagnose with
`src run view ID --log-failed` and `src ci run --repro ID/ticket --no-forge-cache`
in disposable storage. Preserve run/job IDs, findings and logs on the PR. Reproduce only
trusted code without credentials. A local pass never replaces hosted checks. Verify current
head/base, linked issue, approvals and threads, then use an exact-head merge commit and
read both parents. Close a still-open completed issue explicitly. Freeze only after writers
and queue drain. Require independent review and a new current-interaction decision for main.
Verify the tag, downloaded asset digest and consumer smoke before reporting availability.

## Observations, private Bun fixture, 2026-12-28

[Ticket](https://source.tanstack.com/@rebuildup/native-ci-375/pull/2) fixes Issue 1.
The fixture uses direct commands and a digest check in place of project scripts and a full
guard installation. Unauthorized shared import failed planning (2a613841-1861-4d78-b144-2078b96e307f).
After allowlisting, c913559bfbfb3b063172409324609406b4fa3a5e failed in
[32 seconds](https://source.tanstack.com/@rebuildup/native-ci-375/jobs/e022dc2f-2487-46c9-970e-5072513eaefe).
Required check blocked merge. Local --repro returned the identical expected 100, received 99,
zero pushes. The earlier pin 35051e6a7789ebdadf0f9a36592989db1ed9b7b7 was replaced through
742b44c87f670ce3c68219b3db433d3c72927808 by 9e7d332f97bda1973224705bf1c852d643a886ac.
Intermediate cache eb781dd1 missed after scope or bun.lock mutation. A changed test
expected 101 and failed on a hit. Corrupt digest and injected dummy undeclared key each
failed the guard. Final pin and relocated scope produced a fresh 37a096c4 key.
One cold/warm local sample 1881/1377 ms skipped one setup on hit, both ran guard and tests.
Direct build, guard and Bun test took 189 ms on the intermediate fixture. No overall speed
claim or inferred GitHub Actions latency.

[Pass](https://source.tanstack.com/@rebuildup/native-ci-375/jobs/60591436-6616-45dc-a605-d5b4726269b1)
in 23s at 3cf9b35d5bc6d4e7fe113eed10085d0da51fe8c9. Independent Codex static review covered
the pin, lock, digest and unchanged contract. Merge b92336b6c30844d27b950a59bdab86647c38e91c
has first parent 45b4bc890697d2ceda762d96469234b5b9f05d29 and second parent the tested SHA.
Explicit close confirmed. Owner access, required pull, current branch, no skipped checks,
zero required approvals, no conversation requirement. No merge-only enforcement established.
[Freeze](https://source.tanstack.com/@rebuildup/native-ci-375/pull/3) passed in 6s
(76ed806f-776a-c4be-5a09-5599c058767d) yet required check blocked merge because the initial
main 798e7b104b45669828a8aabe978885254c3a18ca lacked the job. No production parity claim.
See [CI](https://source.tanstack.com/docs/ci) and [local execution](https://source.tanstack.com/docs/ci/run-locally).

## Approved private prerelease

Local freeze/quality rejected an injected smoke failure (exit 1) and passed after
restoring the same code (exit 0). Hosted freeze passed. Hosted failing freeze was
not exercised. After explicit approval for this private bootstrap only, the operator
retained required PR and current base, temporarily removed the unavailable check,
merged the approved b92336b6c30844d27b950a59bdab86647c38e91c and immediately restored
and read back freeze/quality with skipped checks disallowed. This exception is not
a normal deployment procedure. Main 3f3e5fb898bc2318b47b9da2798d620d9c3fd25f had
the expected two parents and the tested tree. The downloaded
[prerelease](https://source.tanstack.com/@rebuildup/native-ci-375/releases/tag/v0.1.1-test.1)
price.zip matched the local archive (SHA-256
cf73facc32b3da8a731d49646bb4634ce83014868f74cfc8881c334844ef9a54).
Bun ran the extracted consumer test with one pass, zero failures. No production
distribution, server-enforced merge-only policy or live sync claim.
After restoration the same profile with updated main job evidence and live API
read-back reported both lanes as hosted-candidate. Authorization stayed false.

## Post-bootstrap controls (#375)

- [Freeze trial](https://source.tanstack.com/@rebuildup/native-ci-375/pull/6) at
  3da9e786218f03b9c5c2481c002788ad4e6680ce failed smoke in 9s (38b57e84-7dfa-be93-9af6-d93782221256).
  The required job denied merge. Restored smoke and uploaded dist/digest with the
  native artifact step. Run 99bb5b32-a8e9-9052-cef7-dbbb516e1efc passed in 13s at
  29d4c2b73fdd77e2897b4eb43a452fff3ba80c45. Downloaded artifact b9d7e73d-4cd3-4f09-a723-2a1dbcf526ba
  (two-day retention) contained 871d272f874bf58a287eb9bd0ab32a2b015a32c90e3492a8fcb0c0ba8d17e57a,
  matching SHA-256 of price.ts at that commit. Closed without merging.
- On release-0-1-1 require one approval, dismiss stale approvals, require resolved
  conversations, current branch and verify/ticket. [PR 5](https://source.tanstack.com/@rebuildup/native-ci-375/pull/5)
  passed CI yet src ci checks 5 explicitly required one more approval. No approval was cast.
  A separate [thread](https://source.tanstack.com/@rebuildup/native-ci-375/pull/7#comment-19)
  on release-0-1-3 isolated conversation enforcement at the identical head. May merge
  changed yes → no → yes when opened then resolved. Closed without merging.
  Neither positive human approval nor stale approval invalidation was exercised.
- Generate preflight.ts via guardProbe(fullBaseSha, 'guard-probe-375') in
  [workflows.mts](../scripts/workflows.mts). Use only for an isolated trial with that
  base fetched. Run src ci run preflight tools --no-forge-cache and compare the push
  on the probe branch. Local guard 0.2.0 passed against 3f3e5fb898bc2318b47b9da2798d620d9c3fd25f.
  In a second local run on ticket 4 an ad hoc staged scope-control.json caused AG-DOC-002
  and exit 1. Clean index passed. No quality profile was present (AG-CI-002 advisory).
  [Hosted preflight](https://source.tanstack.com/@rebuildup/native-ci-375/ci/c0cd23ff-7e75-18c9-7152-f68bb347b630)
  at 9722ced315de3a3a64a552ea5edd8d4664b70c22 reported guard missing, exit 127.
