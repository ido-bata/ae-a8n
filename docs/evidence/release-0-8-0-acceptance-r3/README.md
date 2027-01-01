# 0.8.0 re-frozen candidate acceptance r3 (post-#772)

Candidate identity (what every artifact here binds to):

- commit: `b3c3f169add8e914556faf62d3099707485675b3` (release-0-8-0 head, merge of #773)
- npm tarball: `ido-bata-ae-a8n-0.8.0.tgz`, sha256 `4bfd20fa02a37dd87ef78d224d8cefc219f976ba23889e1a9418099a7222a4db` (`npm pack` on the candidate commit)
- host: macOS, Apple Silicon (arm64), After Effects 2026 `26.5.3x9` (installed; not re-driven for this pass)
- consumer plug-in: unchanged from r2 — the #772 diff touches only the
  Node-side driver (`transport.ts`, `owned-watchdog.ts`) and
  `receiver/install.sh`, never the plug-in sources, so the deployed
  binary remains sha256 `124cd2a908361109dcd4ed345984c4c6d90b033eb90ffce1a9b65e0668d968b4`
  (`A8NReceiver.artifact.json` in the r2 directory remains the attestation)

## What this pass is, and what it inherits

The supervisor's latest verdict on #766 accepted the r2 real-hardware
evidence but listed remaining counterexamples against existing
acceptance criteria. PR #773 closed exactly those, and this record
re-binds the candidate identity. Per the supervisor's constraint, the
proven real-AE scenarios are **not repeated**: every changed path is a
fault path, and fault conditions are verified by local
fault-injection tests instead.

Inherited unchanged-boundary evidence (`docs/evidence/release-0-8-0-acceptance-r2/`):

- managed install + verify on real MediaCore (normal path)
- owned one-shot reclaim, B1 exactly-once, B2 quarantine auto-stop →
  reclaim → relaunch → next job, attached route with artifact attestation

New local evidence for the #772 delta (automated test level, no real
AE required):

- `test/receiver/install.test.ts` — skip hook refused on canonical
  aliases of the default destination; staging/backup failure leaves the
  previous deployment fully intact; marker-install failure restores
  bundle + retained generations; rollback failure preserves recovery
  material; verify/uninstall refuse inconsistent sidecars.
- `test/receiver/transport.test.ts` — unconfirmed watchdog (no pid,
  ready=false, ready rejection) refuses before spawn (AE spawn count
  stays 0); owned.json write failure refuses delivery and reclaims the
  spawned instance through the identity-bound path; a validated result
  envelope alone never settles the ledger — only the channel-bound
  terminal record does; a fresh owned launch refuses while a prior
  owned instance may still run (reclaim-failed is never treated as
  success downstream); reclaim-failed verdict persists across
  disconnect.
- `test/receiver/owned-watchdog.test.ts` — readiness record contract:
  ready only on the arm-bound record, never on stale/foreign records.

## Minimal boundary verification on this candidate (verified on real host)

| Check | Script | Result |
|---|---|---|
| Packed install.sh installs the real deployed MediaCore bytes into a staging target root and verifies | `install-staging.log` | `installed … sha256 124cd2a9…`; `verify: OK` |
| Packed install.sh `verify` against the live MediaCore deployment | `verify-mediacore.log` | `verify: OK` — the r2-deployed bundle still attests (plug-in bytes unchanged by #772) |

Both runs used `A8N_INSTALL_SKIP_AE_CHECK=1` only for the staging
target root, which the new canonical-path rule explicitly permits; the
live MediaCore `verify` ran with no hook and needed no AE census.

## Scope notes

- No real-AE scenario was re-run for this candidate, per the supervisor's
  instruction; the r2 logs remain the real-host record for the unchanged
  boundaries and the fault-injection suite covers the changed ones.
- Windows remains `unverified` under the declared scoped guarantee.
