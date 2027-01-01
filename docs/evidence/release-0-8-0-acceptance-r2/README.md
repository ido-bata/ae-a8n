# 0.8.0 re-frozen candidate real-host acceptance (post-#766/#768)

Candidate identity (what every artifact here binds to):

- commit: `634f52250913d7a8f88c0624efdf457b36398cd2` (release-0-8-0 head, merge of #769)
- npm tarball: `ido-bata-ae-a8n-0.8.0.tgz`, sha256 `eb007f600de7f8425befa6cc6740ea3c9dd0b3330da7e0e7289369c676e60cd3` (`npm pack` on the candidate commit)
- host: macOS, Apple Silicon (arm64), After Effects 2026 `26.5.3x9`
- consumer plug-in: built from the packed tarball's `receiver/build.sh` against the operator-supplied AE SDK; `A8NReceiver.artifact.json` in this directory is the attestation manifest (`pluginVersion 0.8.0`, `executableSha256 124cd2a908361109dcd4ed345984c4c6d90b033eb90ffce1a9b65e0668d968b4`, `buildId "unknown"` because the tarball carries no `.git`)
- deployment: `receiver/install.sh install` (from the packed tarball) into the approved MediaCore path, `install.sh verify` → `verify: OK` (`install.log`, `install-verify.log`)

This run re-verifies the boundaries #766 changed on the re-frozen
candidate: the hardened `install.sh` (provenance proof, retained
pruning, atomic manifest/marker, rollback) and the owned-reclaim paths
in `transport.ts` (confirmed-reclaim evidence, `reclaim-failed`
verdict, watchdog-arm precondition). The prior candidate's acceptance
(`docs/evidence/release-0-8-0-acceptance/`, commit `a4bda1e`) remains
the record for the unchanged boundaries.

All scripts drive the **public API only** (`AfterEffects.launch`,
`InAeReceiverTransport`, `ae.call`, `ae.close`) against the unpacked
tarball's `dist/`. Logs are the verbatim stdout of each run.

## Results (verified on real host)

| Scenario | Script | Result |
|---|---|---|
| Managed install + verify on real MediaCore | `install.log` / `install-verify.log` | install OK; pre-#766 legacy retained `0ac89eadc0f0` proven by prefix rule (#768) and pruned; `verify: OK` |
| Owned one-shot: launch → ping/mark → close | `one-shot.mjs` / `one-shot.log` | owned pid 64661 reclaimed +749 ms after close; `ledger.json` empty; `closureVerdict` `clean` |
| B1 response loss → exactly-once | `b1-response-loss.mjs` / `b1.log` | job claimed → SIGSTOP owned pid → deadline UNKNOWN at +765 ms → SIGCONT → marker file exactly 1 line; ledger reconciled empty; next job `pong` |
| B2 quarantine → auto-stop → reclaim → next job | `auto-stop.mjs` / `auto-stop.log` | deadline → quarantine at +66.9 s → owned pid gone +3.4 s → relaunch on same channelDir (pid 83542) → next job `pong:26.5.3x9` |
| Attached route on the user's running AE | `attached-verify.mjs` / `attached.log` | `ownership: attached`; attestation `pluginVersion 0.8.0` / `buildSha256 124cd2a9…` matches the artifact manifest; ping, exception recovery, deadline UNKNOWN (+892 ms), next job; close left the user's AE (pid 87421) running |

## Scope notes

- The owned runs spawned dedicated AE instances (`open -n -g --env`); the user's own AE 2026 and AE 2027 were quit for the install step (install.sh refuses while any AE runs, per #729) and AE 2026 was relaunched afterwards for the attached run. The attached run proves non-interference with a live user instance.
- `uninstall` was not re-run on the real host in this pass; its retained-proof behavior is covered by `test/receiver/install.test.ts` (fake target roots).
- Windows has no real-host evidence for this candidate and no receiver implementation; `docs/evidence/platforms/windows.json` records `unverified` under the declared scoped guarantee.
