# In-AE receiver — product-bundled execution path

- Ticket: [#728](https://github.com/ido-bata/ae-a8n/issues/728) — implementation; parent program [#675](https://github.com/ido-bata/ae-a8n/issues/675)
- Decision: [ADR-0013](../docs/adr/ADR-0013.md)
- Related: [#729](https://github.com/ido-bata/ae-a8n/issues/729) (packaging, target-scoped loading, mutual attestation), [#730](https://github.com/ido-bata/ae-a8n/issues/730) (stop/recovery deadlines, quarantine, requalification), ae-test [#207](https://github.com/ido-bata/ae-test/issues/207) (RouteGate closure)
- Status: **verified on real host** on both qualified platforms — macOS AE 26.5.3x9 (arm64, #675) and Windows AE 2026 26.5.4x3 (win32/x64, #721). Real-host acceptance covers attached and owned one-shot launch, deadline-bounded return as UNKNOWN, response-loss exactly-once (independent marker oracle), quarantine auto-stop and reclaim, and next-job success — evidence in the issue threads and `docs/evidence/`. The qualified matrix is darwin/arm64 and win32/x64 only; Windows ARM64, macOS x86_64 and other AE versions are unverified.

## Problem

Every existing delivery path either starts After Effects itself (script-invocation, startup folder) or requires a receiver somebody else installed (the in-AE dispatcher, aepic's probe). #675 needs a path where a normal developer runs `AfterEffects.launch({ transport: { kind: "in-ae-receiver" } })` against an AE they already use, without ae-devtools, aepic, trigger strings, or per-call consent — and without the driver ever owning or quitting that AE.

## Execution model

The receiver is a small AEGP plug-in (`receiver/`, product-bundled, built by `receiver/build.sh` against the operator-supplied AE SDK) plus a `HostTransport` (`src/driver/receiver/`). It adds **no second host-script implementation**: the job payload is the driver's ordinary per-request entry script (`writeBootstrapScript` output), which `evalFile`s the same `host/a8n.js` every other transport runs. `AEGP_ExecuteScript` is the only execution primitive; there is no RPC listener, socket, or standing network endpoint — the channel is files in a private directory.

Inside AE, `A8NReceiverEntry` (PiPL entry point) does registration-safe work only: store `SPBasicSuite`, resolve the channel root (`AE_A8N_RECEIVER_CHANNEL` or `~/.ae-a8n/receiver`), register the plug-in identity and one idle hook. `ReceiverIdleHook` is dispatched by the host on the AE main thread — the only context where AEGP calls are legal — roughly every 100 ms (`max_sleepPL = 6`). Each dispatch: re-reads `channel.json`, refreshes the heartbeat `state.json`, and handles **at most one** pending job. The main thread is never blocked waiting for work; the hook returns immediately when the inbox is empty.

Per job the plug-in: validates credentials and expiry, verifies `scriptSha256` against the script bytes, writes `outbox/<id>.state.json` = `claimed` **before** removing the job file (delivery proof precedes destruction), runs the script via `AEGP_ExecuteScript`, guarantees a result envelope exists at the job's `resultPath` (`EnsureResult` writes a failure envelope when the script produced none), then writes the terminal state (`done` / `refused` / `expired`, with `reason`/`executeErr` when applicable). A job already claimed is never executed twice: a leftover job file whose id has a state record or a seen-ring entry is dropped.

## Channel contract

Root: `~/.ae-a8n/receiver` by default (`defaultReceiverChannelDir`); overridable per transport. Layout:

```
channel.json                  {v:1, channel, token, generation, createdAt, revoked?}   0600
state.json                    plug-in heartbeat                                             0600
inbox/<id>.job.json           one job per request, atomic .part+rename publish              0600
outbox/<id>.state.json        plug-in verdict, atomic publish                               0600
```

Job document: `{v:1, channel, token, id, method, expiresAt, script, scriptSha256, resultPath}`. The request envelope and result envelope are unchanged — the entry script reads `<session>/inbox/<id>.request.json` and writes `<session>/outbox/<id>.result.json` exactly as on the script-invocation lane, so the driver's `#settle` poll, timeout, UNKNOWN-hold and late-result adoption work unmodified.

`prepareReceiverChannel` mints a fresh `channel` id and 256-bit `token` on every `launch()`. The token gates every job; the channel id binds the heartbeat. `revokeReceiverChannel` (called by `disconnect`/`close`) marks `channel.json` revoked — the plug-in stops claiming on its next poll and leaves the last heartbeat in place, so staleness is the revocation signal the driver reads.

Privacy: root, `inbox/`, `outbox/` and every file are owner-only. On POSIX `mode & 077 == 0` and no symlinks; on Windows the same icacls verdicts the dispatcher channel uses. The plug-in re-checks the same contract before claiming and refuses everything when it does not hold.

## Binding and refusal rules

- `launch()` never starts AE. It prepares the channel and waits ≤15 s for a heartbeat whose `channel` matches and whose `instance`/`aeVersion` satisfy the optional pins (`transport.instance`, `transport.aeVersion`). No heartbeat → `HostUnavailableError` naming the plug-in install path. There is **no fallback** to another transport.
- Artifact attestation (#729): `build.sh` emits `A8NReceiver.artifact.json` binding `os`/`arch`/`protocol`/`pluginVersion` to the executable's SHA-256. The plug-in recomputes that digest of its own executable at runtime and publishes `pluginVersion`, `arch`, and `buildSha256` in every heartbeat. When the caller passes `transport.pluginArtifact` (or `InAeReceiverTransportOptions.pluginArtifact`), `launch()` refuses — `HostUnavailableError`, provably before any job — unless the manifest targets this os/arch and the heartbeat matches version, arch, and digest exactly. A pre-#729 plug-in reports none of these fields and is refused. The attested identity is reported through `attestation().receiverPlugin`.
- Windows route hardening (#761 audit): on win32 the manifest is **mandatory** — `launch()` refuses without `pluginArtifact`, `available()` is false for unqualified platform/arch pairs (e.g. win32/arm64), and `#requirePlatform` re-checks qualification on every entry point. The attached census binds only a **proven** same-install `AfterFX.exe` (`windowsSameInstall === true`); an undecidable image path (`null`) refuses the launch rather than attaching to a guess, and multiple proven candidates refuse as ambiguous. The bound target carries `identity` — the canonical unix-µs kernel creation time the census derives from CIM `CreationDate` ticks — which the plug-in compares exactly against its own `GetProcessTimes` reading (same kernel record, same µs floor); `startedAt` tolerance remains only for channels without `identity`. Ledger `ownerIdentity` uses the same canonical string, and the publish path re-verifies the caller deadline after the async census/ledger I/O so an expired budget produces zero sends.
- `invoke()` refuses (`ScriptNotSentError`, provably unsent) when: a second request is published while one is in flight; `channel.json` was re-prepared or revoked mid-session; the heartbeat now names a different receiver instance; the request file does not match its entry script; or a stale job file for the same id already exists.
- The in-flight guard clears on a terminal state record **or** on the result file existing — the driver resolves the moment the result lands, which can precede the plug-in's `done` write by a pump interval.
- `hostState()` reports `alive`/`unknown` from heartbeat freshness (5 s default); it never reports `gone` — an unloaded plug-in and a crashed AE look identical from the channel, and the driver treats both as unproven.
- `ownership()` is `attached` unless `ownedInstance: true` (#742): the attached transport cannot quit, signal, or prove anything about the AE process. `app.quit` on this lane is the host script's own quit path, gated by the driver's normal ownership rules. The owned route spawns a dedicated instance it may stop — identity-bound termination on `close()`, and automatic reclaim after quarantine (#752) — while attached sessions still never terminate anything.
- Windows owned route (#730): a PowerShell job holder creates a named Job Object with `KILL_ON_JOB_CLOSE` and starts `AfterFX.exe` suspended in that job with `-noerr` and a private channel environment. It verifies job membership before resuming and reports the pid, job name and kernel birth FILETIME. The launcher requires all three, a proven same-install image and an exactly matching census identity. A per-install named mutex excludes cooperating holders; the holder checks for conflicting or unidentifiable processes before creation and immediately before resume. These checks do not prevent a noncooperating application from starting AE between observations.
  Reclaim requires the named job and birth proof: the helper checks that the reported pid is a member with the same FILETIME before terminating the job. There is no bare-pid fallback. A successful job outcome also requires a fresh census with no same-install or unidentifiable `AfterFX.exe`; a residual or census failure leaves reclamation unproven. This census covers `AfterFX.exe` only and cannot prove the absence of other external helpers. The Windows watchdog must report readiness before spawn, and the job proof must be recorded before launch proceeds. The holder retains owner and watchdog process handles and closes the job if either exits, including before proof publication. Unproven reclaim retains the owned and watchdog references and refuses re-entry or a successful `close()`. Previous real-host observations on uuu-win cover the earlier owned lifecycle, not these additional safeguards.
- `verifiesDestination = true`: every post-probe call carries the session marker (`session.require`), and the host script enforces it — a receiver that never answered this session's probe refuses mutations. This is the same mechanism as the dispatcher lane.

## Distribution contract (#729 progress)

This ticket ships the plug-in **source, build script, and artifact manifest**, not an installer. `build.sh` requires `AE_SDK_ROOT` (operator-supplied, never vendored), produces `A8NReceiver.plugin`, PiPL resource, `Info.plist`, ad-hoc signature, `A8NReceiver.sha256`, and `A8NReceiver.artifact.json` (the attestation manifest above). Per-OS status:

| Artifact | Status |
|---|---|
| macOS arm64 `A8NReceiver.plugin` | builds clean (`-Wall -Wextra -Werror`), ad-hoc signed, self-hash + version attestation in heartbeat; load/claim/execute **verified on real host** (AE 26.5.3x9) |
| macOS x86_64 | not built in this ticket (link is `-arch arm64` only) |
| Windows `A8NReceiver.aex` | builds clean on MSVC (#760); attached transport route implemented (#761); installed via `receiver/install-windows.ps1` (#729) and **verified on real host** — owned-instance load, heartbeat attestation (`pluginArtifact`), round-trips, exception continuation, close/deadline reclaim, next-job success, and non-interference with a live AE 27.0 on uuu-win (evidence `scripts/windows/realhost.mjs`, `.tmp/realhost/evidence-*.json`); ae-test CLI `transport:in-ae-receiver` attached one-shot and lifecycle spec (extension round-trip, exception recovery, deadline-bound return, next job) also passed on the real install (ae-test `release/1.4.0`, `examples/real-host/receiver.spec.mjs` + `verify.spec.mjs`) |

Managed placement (#729/#754): `receiver/install.sh` is the product procedure for the one approved shared location — `~/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/` on the operator Mac, the user-scope directory every AE 2026/2027 load scan reads.

```
receiver/install.sh install    <build-outdir> [--target-root <dir>]
receiver/install.sh verify     [--target-root <dir>]
receiver/install.sh uninstall  [--target-root <dir>]
```

- `install` re-hashes the built binary against `A8NReceiver.artifact.json` before copying, refuses while any After Effects process is running (no update during a plug-in scan), and refuses to overwrite an existing `A8NReceiver.plugin` that is not provably ours — proof is the deployed binary's SHA-256 matching the incoming manifest or the `A8NReceiver.ae-a8n.json` marker recorded at install time. A known-ours bundle being replaced is preserved as `A8NReceiver.retained-<sha12>` (no `.plugin` suffix, so AE never scans it) for restore.
- The marker and a copy of the manifest sit **next to** the bundle, never inside it — the signed bundle stays byte-identical to what `build.sh` produced.
- `verify` is read-only: deployed binary SHA-256 vs the recorded manifest/marker, plus the ours-proof. `uninstall` removes the bundle, manifest, marker, and retained copies only when the deployed bytes are provably ours.
- `--target-root` exists for tests/staging; the default is the approved MediaCore path.

Windows counterpart (#729): `receiver/install-windows.ps1 install|verify|uninstall|restore <build-outdir> [-AeVersion <key>] [-TargetDir <dir>]` manages `A8NReceiver.aex` under each AE version's registry-declared `PluginInstallPath` (`HKLM\SOFTWARE\Adobe\After Effects\<ver>`). The shared MediaCore directory under Program Files is deliberately out of scope — it needs elevation and separate owner approval. Mutating commands on the official placement require `-AeVersion` so the target set is explicit; `verify` may omit it and reports every discovered version. The deployed trio — `.aex` + `.artifact.json` + `.ae-a8n.json` marker — is verified and replaced as a unit: manifest/digest attestation before copy, sidecars published before the binary, and the `.aex` moved by same-volume `MOVEFILE_REPLACE_EXISTING` rename so AE never scans a partial file. Any census failure, AE-running state, ambiguous or inconsistent trio, reparse point on the path, or unproven foreign bytes refuses before a single byte changes; a mid-install failure rolls back to the exact prior trio. Pre-update generations are preserved as `A8NReceiver.retained-<utc>-<sha12>-<rand>` trios (no `.aex` suffix, so AE never scans them) and `restore` promotes the newest provably-consistent one back; `uninstall` deletes retained artifacts only when the name proves the content sha256.

`-TargetDir` accepts only a staging directory without reparse points and outside every registered `PluginInstallPath`, regardless of `-AeVersion`. Staging mutations run the same AE census as official installs. Environment variables cannot redirect registry discovery or bypass the census. Only staging supports `A8N_INSTALL_FAIL_AFTER` for rollback testing.

Done under #729/#754: `install.sh` manages the approved MediaCore placement (hash-attested install/verify/uninstall, foreign-bundle refusal, retained-copy preservation), deployed and `verify`-attested on the real host; the ae-test `transport:in-ae-receiver` route is `qualified` on the real-host evidence (ae-test #207/#210).

## Stop / recovery boundary (#730 progress)

A claimed job runs to completion inside AE; there is no in-band cancel. `expiresAt` bounds *unclaimed* pickup only. Timeout → the driver's existing UNKNOWN-hold/timed-out gates apply unchanged (never resend, reconcile by late result or rebuild).

Transport-level quarantine (#730): an in-flight job that reaches `expiresAt + inFlightDropGraceMs` (default 60 s) with **no result file and no terminal state record** is UNRECOVERED — the script may still be running inside AE. The transport then quarantines: every `invoke` refuses with `ScriptNotSentError` until `requalify()` proves recovery. The pump keeps watching while quarantined, so a late result or terminal record clears the quarantine automatically (same-generation late completion). `requalify(timeoutMs)` returns true only on:

- late recovery — the quarantined job's result/terminal record arrived; or
- generation loss — the heartbeat names a different receiver `instance` (AE or plug-in restarted; the wedged generation cannot complete). The channel is then re-prepared (fresh channel id + token, so nothing stamped with the old credentials can be claimed) and the session rebinds under the same instance/aeVersion pins and artifact attestation as `launch()`.

Otherwise it returns false and the quarantine stands — re-entry is refused, matching the driver's rule that an unconfirmed recovery is terminal for the candidate. `quarantine()` exposes the record for diagnostics. Done under #730 and followers: `requalify()` runs on the driver's timeout/quarantine path, ledger entries bind to owner pid + start time (#750), the owned route auto-stops a quarantined instance after a bounded grace (#752), and the real-host B1/B2 acceptance passed on the final candidate (#675 U4/U5, ae-test real CLI).

## Verification state

| Claim | Level |
|---|---|
| Plug-in compiles + links + PiPL resource against real SDK headers | implemented (build log + sha256 in `receiver/build/`) |
| Channel prepare/privacy/job publish/heartbeat parse | automated test (`test/receiver/transport.test.ts`) |
| Duplicate delivery, stale generation, revoked channel, broken request, in-flight guard, instance/aeVersion pins | automated test, same receive path |
| Artifact manifest parse; launch attestation (digest/version/arch match, pre-#729 refusal, wrong-arch manifest, malformed manifest) | automated test (`test/receiver/`) |
| Quarantine on unrecovered job; invoke refusal; late-result recovery; requalify timeout; generation-change rebind + next-job success through the real `host/a8n.js` | automated test (`test/receiver/transport.test.ts`) |
| win32 proven-only census bind; undecidable/ambiguous refusal; manifest-mandatory + arch qualification; canonical unix-µs identity (CIM↔GetProcessTimes); async census with publish deadline recheck | automated test (`test/receiver/transport.test.ts`, `test/windows/agent/ownership.test.ts`); plug-in side implemented (#760) |
| win32 owned route: suspended CreateProcessW + pre-resume job assignment, `-noerr` startup-UI suppression, holder pid attribution, census-confirm, identity-bound terminate, watchdog platform support | automated test (`test/receiver/instance.test.ts`, `test/receiver/transport.test.ts`, `test/receiver/owned-watchdog.test.ts`); **verified on real host** — uuu-win AE 26.5.4x3, owned launch/heartbeat/ops/exception-continuation/close+deadline reclaim/next-job/non-interference (`scripts/windows/realhost.mjs` evidence; `scripts/windows/focus-watch.ps1` recorded zero foreground-window takeover by AfterFX across a full owned lifecycle) |
| win32 in-flight loss / non-resend: killed mid-script job runs exactly once (independent file oracle), quarantine auto-stop reclaims, next job succeeds | **verified on real host** — uuu-win AE 26.5.4x3, `scripts/windows/nonresend.mjs` (extension-method marker, `job1`×1 `job2`×1) |
| Host-side exception → failure envelope → next request succeeds | automated test through the **real** `host/a8n.js` in the ES3 runtime against `FakeApplication` |
| install/verify/uninstall: hash attest, foreign-bundle refusal, update retention, missing/mismatch reports | automated test (`test/receiver/install.test.ts`, temp target roots) |
| Windows install/verify/uninstall: same contract against temp target dirs, foreign-binary refusal, manifest os/hash refusal | automated test (`test/receiver/install-windows.test.ts`, win32) |
| Session marker adopt/require enforced end-to-end | automated test (same path) |
| Real AE load, idle-hook dispatch, `AEGP_ExecuteScript` execution, extension methods, deadline UNKNOWN, exactly-once, quarantine auto-stop, reclaim, next job | **verified on real host** — AE 26.5.3x9 arm64, #675 acceptance |
