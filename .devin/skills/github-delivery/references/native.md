# Source-native delivery

Apply the [binding contract](forge.md) first. Keep GitHub as the default and as
the writer for sync. Adopt only on a private, non-import Source repository with
a single owner for the release ledger. Review the project binding on the published
default branch, shared code, tool digests, permissions, available free CI, data
scope and external runtime once. Historical trial only. Do not copy these private pins. Example from [ticket 4](https://source.tanstack.com/@rebuildup/native-live-376/pull/4):

```json
{
  "mode": "native",
  "repo": "rebuildup/native-live-376",
  "release": "release-0-2-1",
  "delivery": "github-delivery",
  "data": "private-project",
  "ciMilli": 2000,
  "aiMicros": 0,
  "transcripts": false,
  "isolation": "operator-only",
  "repair": "codex",
  "coordination": "exact-head",
  "shared": "rebuildup/native-steps-375",
  "pin": "41230f196cb06f9486734375bf88576fafbdc703",
  "test": "price.test.ts",
  "source": "price.ts",
  "tries": 1
}
```

Use your repo, release and reviewed producer commit. Keep the regular numbered branch
for the existing trusted Codex harness. A broker-enabled project sets isolation to
broker and provisions [the Supervisor](worker.md). The observer settings repair false,
coordination observe and isolation operator-only still work. Never send transcripts,
personal keys or owner credentials to a worker. No paid calls or automatic billing changes.
Drain writers and revoke leases before changing owners or reverting adoption.

## Install v0.21.0 (#388)

Use the published tag in the project root, after reviewing its source. Run the
installed scripts from a trusted copy outside worker control. For existing projects
keep the original skills-lock.json and installed directory for rollback. No global
install or forge migration is required.

```sh
bunx skills@1.12.2 add https://github.com/rebuildup/aude-skills/tree/v0.21.0 --skill github-delivery --agent codex --copy -y
```

Check the resulting .agents/skills/github-delivery contents against the approved
tag and lock the copy. Use Node 26.15.1. For Windows or WSL use pc-setup main
ba6c64298602d167d31ac63c3cc154d2bcdff607, run
`node scripts/toolchain/forge/sourceCli.mjs apply` in that checkout on first
adoption, then replace apply with status. Expect signed Source commit
820628c48c16c50fa81dee3a8cef8bb0ed3cb4d0. Preserve any conflicting launcher,
resolve ownership first and use a dedicated environment. Authenticate with src
and check repo identity, private visibility and disabled GitHub sync.

Install [guard v0.3.0](https://github.com/rebuildup/guard/releases/tag/v0.3.0)
as `"github:rebuildup/guard" = "0.3.0"` under [tools] in the project's mise.toml.
Review the matching archive digest and mise.lock, then use `mise install --locked`.
Check `mise exec -- guard --version`. Do not change the global pin. The release's
[producer inputs](native-ci.md) supersede the historical private fixture below.

Exclude projects with AG-CI-001 waivers from this native release. A broad GitHub
waiver can hide a missing Source lane in guard v0.3.0 ([guard issue 191](https://github.com/rebuildup/guard/issues/191)).
Always compare both lane files, the approved lock and required service jobs independently.
Stop if the approved scope, unwaived profile or service evidence cannot be verified.

Start with repair false, isolation operator-only and coordination observe. Adopt
a separate reviewed binding for each additional capability. A numbered ticket can
use exact-head landing with a protected release branch, current independent
review and exclusive controller. The one-file repair protocol requires one Bun
test, one source and the original test-only failure commit. It is unsuitable for
general changes. Never enable the broker without proven runtime containment.
Normal GitHub delivery stays unchanged. Disable unsupported Factory dispatch,
automatic queue landing, native retry and sync writes. Bootstrap and control
records are still operator responsibilities. On rollback freeze, drain and
revoke first, retain audit records, restore the prior approved tools, skill and
lock together, and check the binding before resuming. Never move a published tag.

## Normal operation

Use Node 26 and the installed [profile.mts](../scripts/profile.mts) from a clean repository
root. Keep the controller, operator files and one durable private ledger directory per
project outside all checkouts, writable only by the trusted service. Serialize control
updates, freeze and dispatch there. No worker-supplied paths or evidence. Do not run
untrusted tests with owner credentials. Use a separate isolated test runtime.

1. Read the Source Issue and agent context. Check the published binding and scope.
   Run [native CI setup](native-ci.md) on adoption or pin drift. Capture the approved
   lock hash from the reviewed producer, base tip and planned job names. Set the
   external control JSON as below with actual values. Reserve worst-case CI in the
   ledger and refresh after each operation. The capacity check cannot enforce a spend cap.
2. Run `node <profile.mts> status <absolute-control.json>`. Old stdin proof alone
   reports planning only. Missing settings or stale evidence block affected commands.
   A main lane without its own plan remains blocked. Check active freeze and generation
   before every write and drain the queue. Keep a single writer until collection.
3. For broker projects use `worker` with the exact broker Policy under broker in that
   file. Set writer to the assigned worker ID and issue to its approved number. After a crash freeze writes, stop the previous supervisor and its entire runtime tree.
   Confirm both externally, then set supervisorStopped, descendantsStopped and frozen
   true, writer none on the protected recovery copy. Run `recover` on that file
   from the trusted service. It can only revoke and audit. Serialize recovery,
   retain any abandoned integration.lock and reconcile before reopening writes.
   Any dispatch error or unconfirmed revocation also retains this project fence. Otherwise
   follow the numbered ticket procedure in [forge](forge.md). Open a Draft with fixes.
4. When verify/ticket fails, use [the repair procedure](factory.md). Reconcile on
   resume. Never approve or merge from that worker. Collect fresh independent review,
   resolve findings, mark ready and capture successful checks on the reviewed SHA.
5. Use `land` with the same proof and the [coordinator ticket record](coordination.md)
   in that directory, writer none and required including verify/ticket. The controller
   validates current service requirements even with zero human approvals. Inspect
   the merge parents and closed issue. Reconcile any uncertain result before retry.
   Re-run dependent lanes after stack sync. Never enqueue, integrate or publish main
   without the separate release decision.

```json
{
  "repo": "rebuildup/native-live-376",
  "release": "release-0-2-1",
  "proof": {
    "release": {
      "sha": "cc2bcb99e7b6ef8bc1af11e0bf872c2919c81f33",
      "jobs": [
        "verify/ticket"
      ]
    }
  },
  "lockHash": "sha256:e43bf9a51206d3228cbc75d4a60c4373d3921d7da7707524eb87a9d0bc080fe3",
  "frozen": false,
  "writer": "codex",
  "issue": 3,
  "pr": 4,
  "base": "cc2bcb99e7b6ef8bc1af11e0bf872c2919c81f33",
  "red": "1371c808a61c86db089c1401779d68221ca7f7e1",
  "failure": "dd891edd-a5b9-2258-3f95-bb81e5379a0a"
}
```

## Measured limits

On the same two-price failure, manual replay required reading the linked PR,
run, current check and test diff. The repair command combined those four observations
and claimed the writer once. One collection command joined both runs and both diffs.
These are command counts, not a measured reduction in human minutes. Direct local red
took 100 ms. The actual Codex red, edit, green, smoke, commit and push took 28.83 s.
Hosted red and green took 10 and 11 seconds. One correction push, zero hosted reruns,
zero ticket-specific human approvals. Initial adoption separately needed a producer
correction and fresh lane after a failed negative control. No matched GitHub wall time
or per-job bill. See [sessions](worker.md) for concurrent revocation, [coordination](coordination.md)
for a saved upper merge, queue refresh, and a real partial integration that stopped safely.
Only verified operations on matching projects are enabled. Cross-identity containment,
unrestricted queue landing, successful native partial retry and paid Factory remain outside proof.
