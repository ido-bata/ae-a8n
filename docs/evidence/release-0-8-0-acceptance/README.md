# 0.8.0 final-candidate real-host acceptance

Candidate identity (what every artifact here binds to):

- commit: `a4bda1ef72703a0e33b1d3de060edf6365cef4f7` (release-0-8-0 head, merge of #757)
- npm tarball: `ido-bata-ae-a8n-0.8.0.tgz`, sha256 `d2a4fbbe299305922619f29a9163b87d19acb728fb41a970fe6d34e663c1b41a` (570 files, `npm pack` on the candidate commit)
- host: macOS, Apple Silicon (arm64), After Effects 2026 `26.5.3x9`
- consumer plug-in: built from the packed tarball's `receiver/build.sh` against the operator-supplied AE SDK; `A8NReceiver.artifact.json` in this directory is the attestation manifest (`pluginVersion 0.8.0`, `executableSha256 124cd2a908361109dcd4ed345984c4c6d90b033eb90ffce1a9b65e0668d968b4`, `buildId "unknown"` because the tarball carries no `.git`)
- deployment: `receiver/install.sh install` into the approved MediaCore path (`~/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/`), `install.sh verify` → `verify: OK`

All scripts drive the **public API only** (`AfterEffects.launch`, `InAeReceiverTransport`, `ae.call`, `ae.close`) against the unpacked tarball's `dist/`. Logs are the verbatim stdout of each run.

## Results (verified on real host)

| Scenario | Script | Result |
|---|---|---|
| Owned one-shot: launch → ping/mark → close | `one-shot.mjs` / `one-shot.log` | owned pid 81761 reclaimed +711 ms after close; `ledger.json` empty; `closureVerdict` `clean` |
| B1 response loss → exactly-once | `b1-response-loss.mjs` / `b1.log` | job `claimed` → SIGSTOP owned pid → deadline UNKNOWN at +763 ms → SIGCONT → marker file (independent oracle written by ExtendScript outside the bridge) exactly 1 line; ledger reconciled empty; next job `pong` |
| B2 quarantine → auto-stop → reclaim → next job | `auto-stop.mjs` / `auto-stop.log` | deadline → quarantine at +66.8 s → owned pid gone +3.3 s → relaunch on same channelDir (pid 8622) → next job `pong:26.5.3x9` |
| Attached route on the user's running AE | `attached-verify.mjs` / `attached.log` | `ownership: attached`; attestation `pluginVersion 0.8.0` / `buildSha256 124cd2a9…` matches the artifact manifest; ping, exception recovery, deadline UNKNOWN (+892 ms), next job; close left the user's AE (pid 10873) running |

Consumer CLI: ae-test `verify.spec.mjs` (`@ido-bata/ae-test` real-host receiver route) ran **1 passed** against this packed candidate after ae-test #211/#212 (`installDir` forwarded to the receiver transport census — required on machines with multiple AE installs).

## Scope notes

- The owned runs spawned dedicated AE instances (`open -n -g --env`); the user's own AE was quit for the install step (install.sh refuses while any AE runs, per #729) and relaunched afterwards. The attached run proves non-interference with a live user instance.
- Windows has no real-host evidence for this candidate and no receiver implementation; `docs/evidence/platforms/windows.json` records `unverified` under the declared scoped guarantee.
