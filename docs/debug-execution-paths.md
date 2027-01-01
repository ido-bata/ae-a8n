# 実機検証入口の棚卸し（#641 D02 / #636 継続）

[`debug-routes.json`](../.config/debug-routes.json) で `qualified` なのは、OS process を生成しない `runner-fake-host` だけ。**全実機 route は `unqualified`、起動前 BLOCKED。実機検証は NOT_RUN**。Windows の固定 fixture も資格化の対象を代替しない。

## 分類

| 分類 | 意味 |
| --- | --- |
| `native-input` | AX / CGEvent / HID / pasteboard / ScreenCapture 等、OS の native surface を直接叩く |
| `ae-bridge` | 製品 API / bridge protocol 経由で実 AE プロセスを起動・操作する（GUI 入力そのものではないが実機プロセスを生む） |
| `watcher` | 常駐・監視ループを持ち、条件成立時に実機操作へ遷移しうる |
| `local-only` | 実機に触れない（fake host・純粋ロジック・文書検査） |

分類は機構を表す。個別 wrapper のない helper や手動手順も、agent による実機操作・観測の許可を意味しない。

## scripts/poc/**（48 files — 実機 PoC 群）

| Path | 分類 | 備考 |
| --- | --- | --- |
| `native/axwalk.swift`, `native/drag.swift` | native-input | AX 走査・drag の生呼出 |
| `input/press-552.mjs`, `input/focus-yield.mjs` | native-input | CGEvent 系キー/フォーカス介入（#552 由来） |
| `drag/*.mjs`（6 files） | native-input | drag/drop 系。`focus-yield` は watcher 的性質 |
| `menu/*.mjs`（6 files） | native-input | menu invoke/observe/pointer/channel。`invoke-gated` は gate 実験跡 |
| `panel/*.mjs`（4 files） | native-input | AX vehicle / mutation / verify |
| `timeline/*.mjs`（10 files） | ae-bridge + native-input 混在 | scrub/keyboard/sky/ruler 等。`sky.mjs` は SkyLight 系の疑い、個別確認要 |
| `session/*.mjs`（5 files） | ae-bridge | boot-attribution / bootstrap-495 / gui-attach / observation-494 / transport-498 |
| `workspace/*.mjs`（2 files） | ae-bridge | dock / switch |
| `dialog/*.mjs`（2 files） | native-input | readings（#462/#451 dialog perception 由来） |
| `evidence/*.mjs`（3 files） | ae-bridge + native-input | stills/overhead は capture 系 |
| `ops/*.mjs`（5 files） | ae-bridge + watcher 性 | supervision-322 / unknown-hold / ledger-durable / isolation-profile / windowops / visual-anchor |

## scripts/isolated-session/**（分離 session 基盤）

| Path | 分類 | 備考 |
| --- | --- | --- |
| `run.mjs`, `runner-agent.mjs`, `dispatch.mjs` | watcher/orchestrator | session 起動の親経路。最重要の admission 適用点 |
| `ae-check.mjs` | ae-bridge（payload） | 実 AE を product API で起動する e2e payload。orchestrator 経由に加え直接起動も可能なため独自 route `isolated-session-ae-check`（unqualified）で `admitRouteOrBlock` を先頭に配置 — session-isolation check は第二の guard であり admission の代替ではない |
| `grant-check.mjs` | native-raw（payload） | TCC permission dialog を実際に raise する payload。直接起動を塞ぐため独自 route `isolated-session-grant-check`（unqualified）で admission。`grantCheck()` export は session-checks が import するため gate は `main()` のみ |
| `diagnostics/permission-probe.mjs` | native-input（観測） | TCC 状態の読取。独自 gate はなく、実機観測の資格もない |
| `diagnostics/analyze-focus.mjs` | local-only | focus log の解析。ファイルを読むだけで OS/AE には触れない |
| `rules.mjs` | local-only | 分離 session の rule 定義 |
| `terminal-job.mjs` | orchestrator payload | `run.mjs` が shared root `probe/` へ publish する terminal lane の runner。子の process group のみを監視 |
| `diagnostics/containment-qualify.mjs`, `diagnostics/containment-job.mjs` | 起動禁止 | 直接実行でも `BLOCKED`、exit 1。診断自体を閉じ込める外側の境界がなく、operator 例外もない |
| `diagnostics/containment-evidence.mjs` | local-only | 保存済み verdict と全 owned process の census を nonce・job・candidate・PID・start で照合。不明・残存は quarantine。双方ゼロでも逸脱防止の証明ではない |
| `swift/hid/input-*.swift`（6 files） | native-input | mouse/drag/clipboard/post/sky/focus/source — 最も危険な層。`input-post` は `CGEventPostToPid`（ADR-0010 の配送車両） |
| `swift/display/*.swift`（6 files） | native-input（観測+一部操作） | screen-record / focus-watch(**watcher**) / list-windows / cursor-pos / window-ops / menu-ax / menu-frame |
| `swift/accessibility/*.swift`（4 files + sha256） | native-input | ax-host / ax-press / ax-prompt / ax-windows |
| `ax-grant.command`, `ax-verify.command` | native-input（人間操作） | test user 用の手動手順。helper の整合性検査は agent の実行認可ではない |

## scripts/verify, inprocess, probe（11 files）

| Path | 分類 | 備考 |
| --- | --- | --- |
| `verify/session-checks.mjs` | local-only（`npm test` の一部） | CI で常時実行。実機には触れない設計を維持すること |
| `verify/acceptance-metrics.js`, `consent-vectors.mjs`, `evidence-gate.js`, `guarantee-boundary.js` | local-only | 証跡・consent ベクトルの検査 |
| `inprocess/proof.mjs` + `proof-host.jsx` | ae-bridge | file channel の prepare/ping 自体は AE を起動しない。実 AE 側の `inprocess-proof` は未資格 |
| `probe/script-trust.mjs`, `probe/startup.mjs` | local-only / ae-bridge | 前者は plist 読取、後者は `ae-bridge-real-host` で起動前に拒否 |

## U4 の実行は管理主体に委ねる（#714）

`AE_A8N_ORACLE_ADMIT` は `.app` の選択に使う。選択した `.app` は `--install-dir` の直下に限る。環境変数や台帳の記載は、起動や観測を許可しない。[U4 の入口](../scripts/realhost-oracle/u4-comp.mjs)は固定の接続先だけを使い、候補パッケージをローカルで import しない。単独の `runProbe` は対象パスが一致しても拒否する。

管理主体は、候補のハッシュを配備済みの不変なバイト列で検証し、対象・操作一覧・世代・リース・独立停止予約と結び付ける。各世代の取得前に、停止期限 T（開始から 300 秒）と回収期限 D（T の 30 秒後）を単調時計で固定する。引き継ぎ後は操作ごとに独立した照合を行い、管理主体が同じ条件を配送と不可分に確認する。起動・公開 API 操作・独立観測はいずれも管理主体が配送し、独立観測は bridge の要求・応答経路を使わない。

操作名と公開 API の対応は次のとおり。管理主体が保持するセッションを使い、U4 自身は公開 API を呼び出さない。

| 操作名 | 公開 API |
| --- | --- |
| `launch` | `AfterEffects.launch(...)` |
| `project` | `ae.project()` |
| `project.info`、`project.createComp` | `project.info()`、`project.createComp(...)` |
| `u4.execProbe`、`u4.slowComp` | `ae.call(method, params, options)` |
| `pendingRequests` | `ae.pendingRequests()`（台帳の参照のみ） |
| `version`、`close` | `ae.version()`、`ae.close({ unsavedChanges: "discard" })` |

管理主体は U4 と同じ単調時計の時刻を使うか、期限を延ばさずに自身の時計へ変換する。B の 3,000 ms には配送前の照合も含まれる。公開 API に指定する予算は 3,000 ms のままとし、管理主体は残り時間で配送と応答待ちを制限する。操作結果は対象・世代・リース・予約・操作名・ドライバーの epoch に結び付けて返す。`TimeoutError` は管理主体が発生元で操作と要求 ID を照合したうえで型を保って返す。U4 自身の待機切れや未照合のタイムアウトは公開 API の結果として扱わない。

B のタイムアウト後は管理元を照合しながら、一致する遅延結果をファイルで待つ。独立観測と `version` の応答で B を確認できなければ、再送も終了命令も出さず、管理主体の隔離に委ねる。C に進むには、A の `quit: true` に加え、D までに管理主体が同じ世代とドライバーの epoch に対する残存ゼロ・保護対象の不変・リース解放を独立に確認し、新しい世代を資格化し直す必要がある。

`RouteGate` は引き続き実プロセスを起動する経路を拒否する。`executionCoverage` は事前確認、固定の合成試験は fake の `version` のみ、プロセス内のタイマーは待機の打ち切り用であり、いずれも U4 の管理主体や独立停止の代わりにはならない。実行先固有の API は未接続で、本番は **BLOCKED**。非 GUI テストは接続契約を検証するが、実機資格と U4/U5 の実測は #636 / #675 に残る。

## CI / workflow 入口

| Path | 分類 | 備考 |
| --- | --- | --- |
| `.github/workflows/ci.yml` | local-only | `npm run check` 系 + `consumer-smoke` / `dispatcher-acceptance` / `packed-package` / `public-api` / `doc-snippets`。コメント上「real lane needs a human」「skip when no AE」で、real-host step は存在しない（実測: AE 非搭載 runner 前提） |
| `.github/workflows/release-gate.yml`, `publish.yml`, `github-packages.yml` | local-only | release/package 系。実機非依存 |

## 製品経由の実機入口（scripts/ 外）

- `src/` の製品 API（`AfterEffects.launch` 等）は consumer が呼ぶ正規経路であり、debug admission の対象は**開発・検証 scripts**側。被験製品が実入力を発行する場合は別途認可・資格化（#636 共通規約）。
- `docs/verification.md` 等の文書が real-host operator に貼らせる JSX probe は、文書上の手順であって自動入口ではないが、実施時は同一契約の対象。

## D03 admission 機構（実装済み・`src/admission/`）

`RouteGate` は `runner-fake-host` の ID、backend、`src/testing/`、owner、containment `none`、空の allowlist を照合する。実機 route を `fake-host` に書き換えたり、機構名と `qualified` を宣言したりしても、生成から終了までを担う executor にはならない。

| Module | 責務 |
| --- | --- |
| `routes.ts` | `admitRoute` は ID・owner・platform・backend version・qualification を照合する。scope は記録であり実行の強制ではない |
| `containment.ts` | Windows Job Object と Linux cgroup v2 は対応 OS で `candidate`、macOS process group は `unproven` |
| `enforcer.ts` | in-process deadline enforcer — monotonic T/D、terminate/residual probe は caller 所有の effect として注入、target code から disarm/extend 不可。`settle()` は T のみ解除し D の残存証明は維持。late D は `deadline-violation`。**controller と同一 process のため controller death を生き残れない** — real-host attempt の唯一の deadline 機構には使えない |
| `watchdog.ts` + `scripts/deadline-watchdog.mjs` | POSIX の独立 process。pgid / cgroup-v2 subtree / spawn-file に対応。verdict の platform・nonce・watchdog PID を照合 |
| `jobwatchdog.ts` + `scripts/job-watchdog.ps1` + `scripts/job-boundary.cs` | Windows 固定 fixture 専用。旧 `scripts/job-launcher.ps1` は exit 2 で拒否 |
| `scripts/prelaunch-gate.mjs` | cgroup-v2 route 用の pre-exec gate — `NODE_OPTIONS=--import` preload として target の第 1 命令を block し、armed marker + cgroup membership 確認後にのみ実行を許す。spawn-file mode と組み合わせて「T/D arm 前に target code が走る」窓を閉じる |
| `gate.ts` | `RouteGate` — record + containment + quarantine を束ねる admission 入口。residual `present`/`unknown` で隔離し、ローカルの成功報告では解除しない |

`test/admission/routes.test.ts` は record の読み込み、未資格・誤った fake 指定・機構名だけの拒否を検査する。実機での強制や復旧の証拠ではない。

## D04 実機入口の境界接続（実施済み範囲）

`run.mjs` の実行経路、`runner-agent.mjs` の polling、`dispatch.mjs` の送信は `isolated-session-orchestrator` を要求する。実機に到達する PoC、startup probe、`ae-check.mjs`、`grant-check.mjs` の直接入口も `scripts/admission.mjs` で照合する。`dist/admission/` がなくても拒否する。配線の検査は `test/admission/wiring.test.ts` と `test/admission/poc-wiring.test.ts`。

### macOS：子の期限と session 全体の隔離は別

`runner-agent.mjs` と `terminal-job.mjs` は子の生成前に独立 watchdog を spawn-file mode で起動する。生成記録の `at` を起点に T = `timeoutMs`、D = T + 20 秒。nonce・watchdog PID・platform・対象 PGID が一致し、残存ゼロを確認した verdict だけを完了または timeout と扱う。timeout は exit 124 を維持する。

両経路は launchd label と `~/Library/LaunchAgents` の名前の増減、crontab の変更を前後で比較する。読取不能も検出事項に含める。agent の `containment.persisted` または terminal の DONE と `probe/<id>.persisted.json` に結果を残す。検出あり・監査結果不明・終了確認不成立は **失敗かつ quarantine**。変更の帰属や防止を証明する監査ではない。

`setsid`、launchd、XPC 経由の仕事は PGID の外へ出られる。別ユーザーの GUI login だけでは足りない。診断にも、controller 死亡・切断後に独立した期限で外側から全体を停止・検査できる専用 VM または同等の検証済み supervisor が必要。guest の証跡で host desktop を資格化しない。

### Windows：固定 synthetic fixture のみ

Windows 10.0.26300.10253 x64、Node 26.15.1、Windows PowerShell 5.1
の既存 SSH session で `runWin32SyntheticJob()` を直接実行。`detached: true`
では標準出力が空で `3858bf6767155a8db7c09030f62797b0` の closure は不明。
`Write-Output 675` 単独でも同じ設定で空、非 detached で `675` を受信。
旧試行は成功に再分類しない。

変更後の `22698d2eb160a56f0e08f2f2f39eeda9` は PID 76352、
作成 FILETIME `134427802096879110`、再開 45 ms、強制終了 2,002 ms、
Job 内 active=0 を 2,004 ms に観測。別照会で対象 PID なし、同 PID の
TCP listen・UDP endpoint は各 0。実行したファイルの SHA-256：

- `src/admission/jobwatchdog.ts`: `e91253130b8e9317d06d48062f08843cb002c1c429fff09d1b1d9a2f5764da60`
- `scripts/job-watchdog.ps1`: `36c136f76b52816babb0fb101db20264dd14410142e3bd05b85a42eb3665686c`
- `scripts/job-boundary.cs`: `e50cd9050e7290f2a3a8c9f4af41951255bad7aaa0d08c21e02daaa5391153e4`

非 detached の PowerShell を直接生成した構成では、controller 終了時に
継承 pipe と専用ファイルの両方で結果を取得できなかった。現行構成では
`scripts/job-owner.mjs` を detached で生成し、その Node プロセスが
PowerShell を非 detached で待つ。controller は期限の強制に関与しない。

実装 tree `8e2107481145ba8a9dbaaecb63661370f54081fa` で
`AE_A8N_WIN32_SYNTHETIC=1` を設定し、`test/admission/jobwatchdog.test.ts`
を Windows 上で実行した。5 成功、Windows 以外限定の 1 件は対象外。
controller が owner 生成直後に exit 73 で終了する試験では、独立した観測側が
run `2f5b1549d347f5066bdc21f2170a9173`、PID 79068、作成 FILETIME
`134427819501133974`、再開 45 ms、強制終了 2,003 ms、active=0 を
2,006 ms に確認。別照会でも対象 PID なし、同 PID の TCP listen・UDP 各 0。
専用出力ファイルを読むのは試験だけで、実行許可にも終了対象選定にも使わない。
切断、window・lease、保護状態への非干渉、実 AE の転送先と helper は未検証。

`node scripts/admission.mjs --win32-synthetic` は `RouteGate` の許可を発行しない単独の検査入口。必要なのは x64 Windows 10 1607 以降の標準構成、`C:\Windows` 配下の Windows PowerShell と `Add-Type`、Node、ビルド済み `dist/admission/jobwatchdog.js`。AE や GUI は不要。追加引数・任意コマンド・外部 PID を受け付けない。

### 製品 owned 経路の synthetic fixture（#730、未資格）

`scripts/windows/jobholder.mjs` は固定 fixture ではなく**製品の owned-instance 経路そのもの**を駆動する検証入口。`launchOwnedReceiverInstance`（job-holder spawn + census 帰属）、`recordOwnedReceiverProcess` + `startOwnedInstanceWatchdog`（detached 独立 watchdog）、`terminateOwnedReceiverInstance` をそのまま使い、payload だけを `scripts/windows/jobtarget.cs` から作る headless winexe（`<fixture>\Support Files\AfterFX.exe` の install 形状）に置き換える。`npm run build` 後に `node scripts/windows/jobholder.mjs`。RouteGate の許可は発行しない。

現行の負例では WMI を使わず、Job 外で同じインストールの合成プロセスを起動する。製品が残存を検出して `still-running` を返し、外部プロセスを停止しないことを確認する。以下は旧版の記録であり、現行候補の全資源回収を証明するものではない。

2026-12-31、uuu-win（Windows 11 Home build 26300、Node 26.15.1）で全 5 scenario が合格。証跡 JSON は `.tmp/jobholder/evidence-*.json`。

- `tree`: Job 内 parent→child→grandchild の 3 process を製品 terminate 経路で回収。main pid kill → holder 終了 → job close で全滅、残存ゼロまで 5,591 ms、outcome `killed`。
- `ownerExit`: owner process 終了後 1,927 ms で残存ゼロ。回収経路は `job-close` — holder は non-detached spawn なので libuv の per-child Job Object が owner 終了時に tree 全体を畳む。detached watchdog は `gone` を観測して result marker なしで終了するのが正常。
- `deadline`: owner 生存のまま watchdog deadline（4 s）で `terminated`、残存ゼロまで 10,067 ms。`watchdog-result.json` あり。
- `escape`: `Win32_Process.Create` で作った escapee は job close を生き残る（Job Object の既知の境界）。census が残存 1 process を検出し `residualDetected` — 呼出側は clean reclaim を主張せず quarantine する設計どおり。escapee は fixture が明示 kill して後始末。
- `nonInterference`: 実行前から存在した AfterFX.exe は全て同一 kernel identity で残存、fixture 残存ゼロ。この run では `preExistingAfterFx: 0`（ユーザー AE 非稼働）で、保護対象 AE への非干渉は未検証のまま。

残る未検証: 実 AE payload での同経路（plug-in load・heartbeat・helper 帰属）、window/focus への非干渉、保護対象 AE が存在する状態での非干渉、`ae-bridge-real-host` route の資格化。

### 製品 owned 経路の実 AE 検証（#729 install + #730 owned + #761 transport、2026-12-31 uuu-win）

`scripts/windows/realhost.mjs` は公開 API 経路そのまま — `AfterEffects.launch({ transport: InAeReceiverTransport({ ownedInstance: true, aeInstallDir, pluginArtifact, ownedWatchdog }) })` — で実 AfterFX.exe を駆動する。`A8NReceiver.aex`（build `de33395`、sha256 `1fc6b614…`）は `receiver/install-windows.ps1 install -AeVersion 26.0` で AE 2026 の `PluginInstallPath` のみに導入し、`verify` で manifest 一致を確認済み。ユーザーの AE 27.0 には未導入・未接触。

実測（AE 26.5.4x3、ユーザーの AE 27.0.1 が Session 1 で稼働中のまま実施）:

- launch 11–29 s（cold 28 s、warm 11–17 s）、heartbeat attestation は `pluginArtifact` で build 同一性を強制、`version()`/`project()` round-trip 56–180 ms
- 例外後継続: 存在しない `.aep` の `openProject` が host error を返した後も `version()` が応答（job1/job2 両方）
- `close()` 回収: residual zero、650–2,500 ms
- watchdog deadline: 120 s / 60 s deadline で所有 AE を kill、residual zero（独立 reclaim 実証）
- 期限後の次 job: unclean kill 直後の relaunch も成功（下記 `-noerr` 修正後）
- 非干渉: 稼働中のユーザー AE 27.0（pid + kernel identity）は全 run で同一 identity のまま残存。所有側 residual ゼロ
- launch 時間分布: 11,449 / 11,655 / 11,682 / 11,855 / 12,121 / 13,379 / 16,622 / 16,928 / 17,718 / 18,220 / 28,827 ms（cold start を含む）

**非再送（in-flight loss、独立 oracle）**: `scripts/windows/nonresend.mjs` は extension method `a8nmarker.run`（`ae-a8n extension build` 製 host script、`authorization.extensionMethods` で grant）が marker file に `RUN <tag>` を書いてから `$.sleep(60s)` する構成で、session A が `timeoutMs: 8s` で呼ぶ。job は claim され marker を書いた後 sleep 中に quarantine auto-stop（`inFlightDropGraceMs: 3s` / `ownedStopGraceMs: 2s` に短縮した test hook）で owned AE ごと kill される。session B の新規 owned launch で `job2` が完了するまでの全過程で marker は `job1` ×1・`job2` ×1 — kill された job の再実行は一度も起きない（PASS、evidence-nonresend-*.json）。caller deadline超過の call は `did not answer ... within 8000ms` で reject、reclaim は caller 操作なしの独立経路。

**ae-test CLI one-shot（attached route）**: ae-test `release/1.4.0` を `file:` 依存で本 worktree の build に繋ぎ、`examples/real-host/receiver.spec.mjs` を `node dist/cli.js --config examples/ae-test.receiver.config.json --transport in-ae-receiver --install-dir <AE2026> --receiver-plugin-artifact <760 build manifest>` で実行。事前に AfterFX.exe（AE 2026、`-noerr`）を手動 launch して plug-in を既定 channel root（`~/.ae-a8n/receiver`）で待機させ、CLI は attached で bind → `version()` round-trip 成功（launchMs 1,549 / body 95 ms / teardown ok / report `transport: "in-ae-receiver"`、AE 26.5.4x3）。run 後に起動した AE 2026 のみ正常終了させ、ユーザー AE 27.0 は不変。ae-test CLI は `ownedInstance` を公開しないため one-shot 証明は attached route で取得 — owned route の one-shot は `realhost.mjs` の公開 API 経路が担う。

**ae-test CLI lifecycle spec（attached route）**: `examples/real-host/verify.spec.mjs`（`ae-test.receiververify.config.json`、host script は本 worktree の `extension build` 製 `verify-host.jsx`）を同構成で実行し **1 passed**（9,979 ms）。extension round-trip（`aeverify.ping`）、例外→回復（`aeverify.fail` 後に ping が同一 pong を返す）、deadline 内 UNKNOWN 返却（`aeverify.sleep 3000ms` を `timeoutMs: 800` で呼び budget 内 reject）、wedged job の late result 着地後の次 job 成功まで、通常 CLI から実機成立。証跡 ae-test #207 コメント。

**発見と修正**: unclean 終了（watchdog kill・process kill）の次回 launch で AE が Repair Options modal（"faulty plugins, scripts, extensions, or corrupt preferences… Continue / Start Safe Mode / Manage Plugins"）を出し、plug-in load 前に停止して heartbeat timeout になることを実機で確認（modal は `#32770` + DroverLord 描画で UIA から文字を読めず、PrintWindow→OCR で同定）。macOS の `-noerr`（#744）と同じ役割として job-holder の `CreateProcessW` cmdline に `-noerr` を付与し、unclean kill → 即 relaunch の cycle で解消を実測（修正前は同条件で heartbeat timeout、修正後は 12 s で heartbeat）。`close()` の graceful quit 経路は維持。

**プラットフォーム制約（実測）**: AfterFX.exe は install 単位で single-instance — 同一 install の 2 つ目の launch は既存 instance へ forward して即終了し、census 帰属が fail-closed で拒否する（job-holder pid が census に現れない）。別 version の AE 併存は問題ない（ユーザー AE 27.0 稼働下で 26.0 owned が正常動作）。したがって owned route は「同一 install の AE が 1 つも動いていない」ことが前提条件。

**観測された一過性の停滞**: 15:24–15:52 JST 頃、owned 2026 が plugin scan 前（`Plugin Loading.log` 未更新）で 90 s 超停滞する期間があった。原因は未確定 — 同時間帯に停止した AE 群（stand-in・probe 残骸）が共有 Adobe リソースを握っていた可能性と、Repair Options modal の存在が重なって判別できなかった。全プロセス消滅後は再現せず。`ae-bridge-real-host` route の資格化判断では、この停滞の再現条件を切り分ける必要がある。

**window/focus 非干渉**: `scripts/windows/focus-watch.ps1`（`GetForegroundWindow` を 400 ms 間隔で sampling）が owned launch→job→close の全期間（16:44:37–16:45:03 JST、evidence-2026-12-31T07-44-37 run と同時刻）を記録。foreground を保持したのは WindowsTerminal 134 sample・Code 5・vivaldi 3（いずれもユーザー自身のアプリ遷移）で、**AfterFX.exe は 1 度も foreground を取らなかった** — owned launch は focus を奪わない。証跡 `.tmp/realhost/foreground-samples.csv`。

残る未検証: helper 帰属の個別 census（Job close が tree 全体を畳むことは synthetic fixture で実証済み）、`ae-bridge-real-host` route の資格化。

独立した PowerShell owner が無名・非継承・breakaway 不許可の Job Object に `KILL_ON_JOB_CLOSE` を設定する。固定の PowerShell `Thread.Sleep(30000)` を `PROC_THREAD_ATTRIBUTE_JOB_LIST` で生成時に Job に入れ、停止状態で所属と PID・作成 FILETIME を確認する。期限監視の開始後にのみ再開する。

旧版の `forcedMs` は `TerminateJobObject` の**直前**の経過時間を切り捨てた値。
2,002 ms と 2,003 ms はどちらも T 違反。D 内の回収で相殺しない。

実装 tree `417fb31b6198d299b79a25109ea8ac9fc8b2e836` の固定負荷は
`CreateSleeper` 直前の `Stopwatch.StartNew()` が起点。計測周波数は
10,000,000 ticks/s（1 tick = 100 ns、実行スケジューラの精度ではない）。
T = 2,000 ms のうち末尾 100 ms を停止要求用に確保する。要求直前の値が
20,000,000 ticks を超えた場合、または active=0 の観測が D = 50,000,000
ticks 以上の場合は受理しない。下表はすべて起点からの生の ticks。

| run | arm | resume 復帰 | 停止要求直前 | 復帰（成功） | Job 内ゼロ |
| --- | ---: | ---: | ---: | ---: | ---: |
| `2d9616a096c74babd59ce65755860db6` | 422031 | 429911 | 19034521 | 19046795 | 19054101 |
| `b53b317fded4fe67e27e72998deeaa6f` | 389092 | 396461 | 19030438 | 19041029 | 19046088 |

専用 stdin で完全な run ID と EOF が揃った時点で固定負荷の開始を委任する。
途中で切れた場合は PowerShell を生成しない。後者の試験は送信完了後に
controller が exit 73 で終了する。切断で動作中の時計を初期化しない。
通常の合成入口は実行前に checkout 内に排他的な claim を保存する。
別候補・別 run・期限違反・未完了の結果では解放しない。これは Job の照合で、
独立したホスト全体の監査ではない。別 checkout を通じた再入場、owner 自身、
外部 helper、window、port、ホストの lease、保護状態を D 内に独立照合した
証拠はない。試験用の出力ファイルは実機の復旧権限にならない。

`AfterFX.exe -r` は Job 外の既存 AE に処理を転送しうる。起動元の Job が空でも、転送先・attach 先・別経路で生成される helper の所有や終了は証明できない。実 AE には既存ユーザー環境から隔離した専用環境、転送・外部 attach を防ぐ起動経路、helper を含む独立した期限と非逸脱境界が必要。保護対象への非干渉と PID・開始時刻で識別した全 owned process の残存ゼロを別々に確認するまで BLOCKED とする。

### `uuu-win` の既存 Windows 経路は起動前 BLOCKED（2026-12-29、#721）

承認済みの端末 `uuu-win`（Windows build 26300）を tailnet の登録情報、既存 SSH 接続、ホスト名で照合した。SSH は Session 0 にあり、Explorer と利用者の AE 27.0.1 は Session 1 で稼働していた。検証候補 `%USERPROFILE%\app\Adobe After Effects 2026\Support Files\AfterFX.exe` の版は 26.5.4。利用者の 27.0 用 Startup フォルダーにあったのは `a8n-dispatcher.jsx.off` であり、起動済みの dispatcher を示す証拠ではない。許可範囲外のアカウントやプロセスには接触していない。

[Adobe のスクリプト資料](https://helpx.adobe.com/after-effects/using/scripts.html) によると、`AfterFX.exe -r` は既存インスタンスでスクリプトを実行する。候補を別の実行ファイルに固定しても、初回の送信先を Job 内の起動世代に固定できない。プロセスをまとめて停止する [Windows Job Object](https://learn.microsoft.com/windows/win32/procthread/job-objects) の対象は所属プロセスに限られ、`Win32_Process.Create` で作られた子は既定で所属しない。Job 内が空でも、外部の転送先や helper が残っていないとは限らない。

既定チャネルの `%USERPROFILE%\.ae-a8n\dispatcher\state.json` は確認時に存在しなかった。別チャネルの不在までは意味しない。dispatcher は既存インスタンスへの接続（`attached`）であり、Windows の有効化にも `-r` を使う。有効化後も [#672](https://github.com/ido-bata/ae-a8n/issues/672) のようにモーダルで heartbeat が停止し得る。停止を終了や再送許可とは扱えない。`aerender` はレンダリング専用で、コンポジション編集や `app.quit` を含む公開 API 経路の代わりにはならない。固定の合成 Job 検査は変更せず、実機の起動許可には使わない。

公開 API と組み込み transport は、既存 AE の有無を調べる前にこの Windows 経路を拒否する。利用者の AE を閉じたり、Startup を有効化したりして回避しない。この判断は上記の候補と経路に限り、Windows 上の別経路の可能性までは否定しない。実機操作と回収の検証は **NOT_RUN**。

### 実 AE 用の最小構成案（未導入・過去の検討）

対象は Windows での情報取得と使い捨て comp 操作だけ。最短候補は
`installDir` を固定した `script-invocation` を、別の実行先へ転送できない
専有単位内で使用する経路。現状の共有ホストでは起動しない。

| 経路 | 実装と既存証跡 | 起動を許可できない理由 |
| --- | --- | --- |
| Windows script | `ScriptInvocationTransport` は初回に引数なしで起動し、各送信では `AfterFX.exe -r` を別に起動する。前後の全インスタンス一覧、起動 PID、生成時刻、実行ファイルを照合し、所有確認時のみ `app.quit` を要求する。 | `-r` は PID を指定できない。初回 probe の送り先と、Job 外のプロセスに転送されないことは保証できない。以後の `session.require` も受信後の検査。 |
| Windows dispatcher | `in-ae-dispatcher` は heartbeat の instance と版を検査し、各要求に `target` を付ける。再起動で別 instance になれば拒否。 | 起動は行わず `ownership()` は `attached`。activation の nonce と PID が一致しても所有権ではない。`activateDispatcher` 自体は Windows で `-r` を使う。ae-test の `owned` 条件を満たさない。 |
| macOS script | `open` と `osascript` で対象ユーザーの bundle へ送信する。 | 別 uid と PGID では LaunchServices・XPC の仕事を外側から回収できない。dispatcher もユーザー別の既存チャネルに限られる。 |

[旧配布物の記録](evidence/windows-2026-11-18/README.md) は対話セッションの
Windows build 29708、AE 26.5.3、ae-a8n 0.3.0。初回起動に 76,950ms を要した。
[所有確認の後続試験](windows-verification.md#process-ownership-39) には shim なしで
`owned` と終了を観測した例もある。これらは現行 build、起動前の隔離、
独立強制回収の証明ではない。起動に操作の 500ms や合成 Job の T を流用しない。

過去の照会では `D:\4_apps\adobe` 配下の 2026 は 26.5.4、2027 は 27.0.1。
対話シェルは Session 1 で、SSH の子に対話デスクトップの専有は引き継がれない。
`AdobeUpdateService` の稼働だけでは対象操作の依頼先とは判断できない。
子の生成を許可した実 AE で、各 helper・サービスの起動元、実行先、
Job 所属、終了、window と endpoint の集合を対応付けた証拠はない。
既存 SSH は Session 0。Windows 11 Home build 26300 では `vmcompute` は稼働中で
`HypervisorPresent=True`。一方、`vmms`、`Get-VM`、`vmrun`、`VBoxManage` は
照会結果になく、専有対話環境の世代を固定して外から停止・照合できることは
確認できない。`hcsdiag list` の稼働 VM は WSL、`wsl --list --verbose` では
Ubuntu だけ。ホスト側 Windows の AE をこの Linux VM ごと停止することは
できない。Mac の Lima に登録された instance はない。停止中の別設備や
別の管理基盤の不存在までは確認できていない。

`@ido-bata/ae-a8n/testing` の `SyntheticTarget` は管理面の契約試験専用。
管理者が物理対象ごとに一つの保存先を割り当て、job 名、候補、checkout に
依存せず先着一件だけを取得する。管理面が世代と nonce を発行し、照合中も
取得を拒否する。`managedJob` で取得した世代は、同じ管理者が保持する子の
終了確認、独立観測、再資格化のすべてを取得時の D 内に要求する。管理者の
喪失後はファイルを開き直しても解除できない。再起動後の独立再資格化は未実装。
合成試験で使う配置鍵と同一ユーザーが書けるファイルは製品の信頼境界にならない。
このクラスを製品の起動許可や Windows Job の解放証明には使わない。

Windows の `MANAGED_FAKE_TEST` は試験用コンパイルに限り、管理親を
`PROC_THREAD_ATTRIBUTE_JOB_LIST` で停止状態から所属させる。親の外側の
PowerShell 内で専用スレッドが単調時計と非継承の無名 Job を保持し、
所属確認と監視開始の後だけ再開する。親が消えても `TerminateJobObject` と
active 数の照合を続ける。最後のハンドルが閉じれば `KILL_ON_JOB_CLOSE` が
働く。所有 PowerShell の消失試験では、外の試験用 Job がその PowerShell と
子孫を初命令前から包含し、内側 Job のハンドルを複製せず active 数を照合する。
生存したままの停止には外側の期限強制が別途必要。これで最外の試験機構自身の
喪失や実機の再資格化まで証明したことにはならない。通常配布の
`--win32-synthetic` にプログラムや作業ディレクトリを渡すことはできない。

実機で必要な最小経路は、対象セッションを専有し、情報取得と使い捨て comp の
作成だけを許可する経路である。`AfterFX.exe -r` は転送先 PID を固定できない。
起動前の別インスタンス排除と、作成後に Job 外へ転送されない制約の両方が必要。
同じ Job の子は停止対象だが、外部サービスに依頼した helper は含まれない。
対象外への依頼を拒否するか、外側の所有単位でまとめて停止・照合する必要がある。
送信後の応答遮断時には、同じ bridge の応答とは独立した観測元から
対象プロジェクトと操作 ID の一致を確認し、未確認なら再送も次の起動もしない。

以下は独立停止機能のある専有ゲストを想定した過去の設計案である。#721 の次の手順として VM や別ホストを探したり、起動したりする必要はない。既存の候補は BLOCKED のままとし、起動前に送信先を固定し、独立して停止・照合できる経路が示されたときに再評価する。

1. 既存の管理機能で破棄可能な Windows ゲストを 1 台だけ借りる。永続ユーザー
   データを持たない専用イメージ、利用許諾済みの AE、対話セッション、
   独立管理面が必要。共有ドライブ・クリップボード・ホスト統合・外部操作経路は
   分離し、ライセンス通信を含めて外部副作用が制限できなければ開始しない。
2. 管理面で VM ID、起動世代、イメージ、パッケージ、owner、runner、許可操作、
   nonce、T/D を固定する。ゲスト起動前に別管理者プロセスの自動停止を予約。
   予約の読戻しが成立するまで委任しない。転送先や helper をゲスト外に
   作れないことを負例で確認する。attach と共有セッションは対象外。
3. 管理面の単調時計で起動から回収までを測る。通信断、owner 停止、ゲスト停止、
   強制停止 API 失敗を合成負荷で先に試験する。D は停止と独立照合の実測から
   事前に定める。Job の 2 秒と 5 秒を転用しない。VM 電源断、仮想 NIC、ディスク、
   lease、管理プロセス、保護対象の差分を独立照合し、不明なら管理面で隔離する。
4. 資格成立後だけゲストごとに A/B/C を行う。B の応答遮断前に固有名の comp と
   検証用フレームを作成し、ゲスト外の読取専用検証器で出力を照合する。B の
   再送や同一 bridge の自己申告で補わない。照合済みの停止後だけ C に進む。

費用単位は専有ゲスト時間、イメージと差分ディスクの容量、AE 利用枠、管理面の
利用枠。既存枠の有無と単価は未確認。既存端末の機能追加や再起動は行わない。
復元対象は管理面の専用割当とネットワーク設定のみ。既存ユーザー環境を
ロールバック対象にしない。Mac の撮影・CPUI 入力・Undo の資格には転用しない。
