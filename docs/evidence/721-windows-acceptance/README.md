# #721 Windows real-host acceptance — uuu-win runs

Real-host acceptance for the in-AE receiver route on Windows, executed
against the packed consumer before the 0.9.0 version bump. Every JSON in
`realhost/` and `aetest-*/` is the verbatim run record; nothing here was
edited after the fact.

## Candidate identity (what these runs bind to)

- repository commit: `ea5aab0d6f776dbed70f654e0b0a9e251032b2fa`
  (`release-0-9-0` head at pack time). `de0c8e0` — the only later commit
  before the 0.9.0 prep — touches `scripts/windows/realhost.mjs` and
  `nonresend.mjs`, which are **not** in the package `files` list; the
  distributed payload is byte-identical.
- npm tarball: `ido-bata-ae-a8n-0.8.0.tgz`, sha256
  `0fa21f390bed9451320880bb310998424476fbaf2691fe98a18806ba143edf04`.
  It was packed while `package.json` still read `0.8.0`; the 0.9.0 bump
  changes `package.json`/`src/version.ts`/docs only, and the final
  0.9.0 pack is re-verified separately in the release acceptance.
- host: `uuu-win`, `platform: win32`, `arch: x64`, Node `v26.15.1`.
- After Effects: `26.5.4x3` (build `3`), installed at
  `C:\Users\rebui\app\Adobe After Effects 2026` — a per-user install
  outside `Program Files`.
- consumer plug-in: `A8NReceiver.aex` built by
  `receiver/build-windows.ps1` from the packed tarball's `receiver/`
  sources (MSVC + operator-supplied AE SDK). `A8NReceiver.artifact.json`
  in this directory is the attestation manifest:
  `executableSha256 d6a92d072d4a40de67e31d963076a439def00ab224e66611a65fc30980e82e92`,
  `pluginVersion 0.8.0`, `buildId ea5aab0`, `os windows`, `arch x86_64`.
- deployment: `receiver/install-windows.ps1 install <build> -AeVersion 26.0`
  into the registry-declared `PluginInstallPath`
  (`<AE install>\Support Files\Plug-ins\`); `verify` reported the
  deployed trio consistent. The `.aex` sha256 above is the effective
  installed binary.

## Drivers

- `scripts/windows/realhost.mjs` @ `de0c8e0`, sha256
  `f0f90545bffc8d83cd8b976c42acf08609a9fd77063d7483a5957111ede6a036`
- `scripts/windows/nonresend.mjs` @ `de0c8e0`, sha256
  `22def20b686f849e813b259d6b1f778443409d5ac817ccb98ff948a1e31d6d46`

Both drive the **public API only** (`AfterEffects.launch`,
`InAeReceiverTransport({ ownedInstance: true })`, `ae.call`,
`ae.close`) against the unpacked tarball's `dist/`. `scripts/` is not
distributed, so driver edits cannot change the payload under test.

## Results (verbatim verdicts in each JSON)

| Run | File | Verdict | Notes |
|---|---|---|---|
| owned 2-job | `realhost/evidence-2027-01-02T02-09-58-074Z.json` | pass | launch ~22.3 s/16.8 s, round-trips, `app.quit` reclaim, next job on same channel |
| owned 1-job | `realhost/evidence-2027-01-02T02-11-12-905Z.json` | **fail: job1** | `app.quit` did not answer within 10 000 ms → honest UNKNOWN (`job1Error`); `nonInterference.pass: true`, zero residual. **Retained as a failed attempt** — see classification below |
| deadline probe | `realhost/evidence-2027-01-02T02-14-56-593Z.json` | pass | watchdog `terminated` the owned tree; reclaim ~129.0 s from arm (deadline 120 s); `closeError` is the expected post-reclaim UNKNOWN |
| owned 1-job | `realhost/evidence-2027-01-02T02-33-02-504Z.json` | pass | same shape as the 02-09 run, single job |
| owned 2-job | `realhost/evidence-2027-01-02T02-33-46-544Z.json` | pass | second full 2-job pass |
| deadline probe | `realhost/evidence-2027-01-02T02-36-25-321Z.json` | pass | watchdog `terminated`; reclaim ~130.5 s from arm; zero residual, lease gone |
| non-resend A | `realhost/evidence-nonresend-2027-01-02T02-17-40-186Z.json` | pass | job killed mid-script ran exactly once (marker oracle: `job1`×1); reclaim ~39.9 s; next job `done:job2` on fresh instance |
| non-resend B | `realhost/evidence-nonresend-2027-01-02T02-34-58-588Z.json` | pass | same, reclaim ~40.8 s |

Timing notes (do not conflate): the ~129–130.5 s figures are measured
from watchdog **arm** to proven reclaim at the 120 s deadline — the
caller's own deadline-bounded return is the separate `closeMs`/UNKNOWN
path (~10 s bound). The ~40 s non-resend reclaims are the quarantine →
watchdog stop path under `inFlightDropGraceMs 3000` /
`ownedStopGraceMs 2000`, again distinct from the caller's return time.

### The failed `app.quit` attempt — classification

`evidence-2027-01-02T02-11-12-905Z.json` is kept as `fail`, not dropped:
the run's job work had completed and the failure is confined to the
`app.quit` ExtendScript call exceeding its 10 s bound (UNKNOWN — the
driver cannot prove whether the process exited). The same run still
recorded `nonInterference.pass` and zero residual, and the identical
1-job and 2-job configurations passed in the three subsequent runs
(02-14-56 probe, 02-33-02, 02-33-46) plus both non-resend runs — i.e.
the reclaim and next-job properties the attempt exercised are proven
elsewhere in this set. It is classified as a non-reproducing
close-path timeout on this host, recorded honestly per the #777 AC; it
is not counted as a pass and does not by itself block the route verdict,
but it stays visible here and in #721.

## Consumer: ae-test CLI runs (packed tarball + ae-test 1.3.0)

The consumer lane installed `ido-bata-ae-a8n-0.8.0.tgz` (same sha256 as
above) plus `@ido-bata/ae-test@1.3.0` (packed tarball) in
`.tmp/runs/721-cli-owned/` and ran the specs in `specs/` —
`package.json` there is the consumer manifest. `sourceSha` in each
conformance record is `ceff67e` (`ae-test release/1.4.0`).

| Results dir | Contents | Verdict |
|---|---|---|
| `aetest-owned/` | `owned-verify.spec.mjs` — extension round-trip, exception recovery, deadline return, next job | report: **passed** (cleanup `quit: true`, `transport: in-ae-receiver`, owned) |
| `aetest-attached/` | `attached.spec.mjs` — read-only smoke against a running AE | report: **passed** |
| `aetest-attached-verify/` | `verify.spec.mjs` — full verify spec against the attached instance | report: **passed** |
| `aetest-hang/` | `owned-hang.spec.mjs` — the wedged-job/quarantine attempt | report: `partial`, empty results — the run quarantined and left a pending-recovery record (reconciled manually afterwards; see #721 thread) |

Each `conformance.json` records `ok: false` with
`host-provenance-unknown` / `conformance-expectation-mismatch`: ae-test
1.3.0's classifier does not recognise the `in-ae-receiver` transport as
a real-host provenance. The spec results themselves passed on the real
install; the conformance/provenance fix is tracked separately as
ae-test#216 and is not claimed here.

## Census and non-interference

Every `realhost/*.json` carries `preExisting` (the `AfterFX.exe` census
before launch — empty on all runs) and `nonInterference` (`pass: true`,
`lostOrRecycled: []`, `targetResidual: []` on all runs): no
pre-existing AE process was touched, and no owned residual survived
reclaim. The deadline-probe JSONs additionally record
`holderGone`/`watchdogGone`/`leaseGone` and `observedResourcesCleared`.

## Reproduce

From a checkout of `release-0-9-0` (or this evidence's commit):

```powershell
# build + install the plug-in per README "First run" (Windows), then:
node scripts/windows/realhost.mjs --jobs 2
node scripts/windows/realhost.mjs --jobs 1 --deadline-probe
node scripts/windows/nonresend.mjs
```

The scripts write a fresh `evidence-*.json` under
`.tmp/realhost/`; compare shape, not timestamps.
