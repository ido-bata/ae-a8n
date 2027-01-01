# 直接操作の耐障害性マッピング（#693 / 親 #675・#337）

通常の公開入口（`launch` / call / `close`・`terminate`）に対して、観測・予防・
復旧・期限・残存・次操作可否の 6 側面を、実装・試験・証拠レベルと対応付ける。
観測 worker 化（#687）だけをもって復旧済みとはしない — 各セルは「何が
保証され、何が未確認か」を分けて記す。

証拠レベルの表記は `AGENTS.md` の verification taxonomy に従う
（`automated test` / `fake/mock only` / `verified on real host`）。
実機 qualified lane（#636 の専有実行単位認定）は未成立であり、実機欄は
unqualified 計測 lane の観測を含む。

## launch

macOS では [ADR-0012](adr/ADR-0012.md) に従い、公開 API の組み込み transport と U4 が同じ判定で実機接続を拒否する。`launch` と `attach` はセッション領域を作る前、`resume`、`rebuild`、`terminate` は組み込み経路の来歴確認や回収を始める前に止まる。`RouteAdmissionError.recovery` は `{ delivery: "not-sent", state: "not-required", reentry: "blocked" }`。台帳の変更や dispatcher の選択で解除できない。渡された fake や独自の transport での `launch` / `attach` は引き続き利用できるが、独自 transport の安全性を認定するものではない。

| 側面 | 実装 | 試験 | 証拠 |
| --- | --- | --- | --- |
| 観測 | session 確立時に `SessionSupervision` が monitor を起動（`src/api/lifecycle/launch.ts`, `src/driver/runtime/supervision-session.ts`）。probe は worker thread 上で動き、caller の event loop を飢餓させない（#687, `src/supervision/observe/worker-probe.ts`）。readiness は `READINESS_TIMEOUT_MS = 180s`（`src/driver/script-invocation.ts:432`）で有限。 | `test/supervision/`、`test/api/operation-timeouts.test.ts`、worker-probe 回帰 test | automated test + 実機（unqualified lane、#682 run8） |
| 予防 | launch 前に route admission が未回収 claim を拒否（ae-test 側 `RouteAdmissionError`）。所有権は launch provenance で `owned` のみ付与。既存/attached/帰属不明の AE は起動対象にしない。 | `test/admission/`、lifecycle の claim 系 test | automated test |
| 復旧 | launch 失敗時も `TraceWrites` を drain してから返る（#680/#675）。起動直後の modal は supervision の分類経路に載る。macOS では非クリーン終了の stale `AppStates` が次回 launch を BirthPrefs modal でブロックする既知ループがあり、`terminateSessionHost`/rebuild が scrub で除去（#466, `src/platform/darwin/app-state-registry.ts`）。 | `test/api/` launch 失敗系、`docs/evidence/modal-rearm/` | automated test + verified on real host（#466） |
| 期限 | readiness 180s。caller deadline は ae-test の `RunDeadline`（caller/stop/recovery）が launch を含む各境界で判定し、`SpecLoadTimeoutError` が spec import を per-file で bound（ae-test #201）。 | lifecycle の deadline 系 test（`launches nothing when the caller deadline already expired` 等） | automated test |
| 残存 | 起動途中失敗は provenance/trace に記録。`pendingLaunch()` が未解決 launch を保持し、解除は typed pre-host 証明のみ（ae-test #192 再監査）。recovery.json が deferred recovery の outcome を durable に残す。 | lifecycle recovery test 群 | automated test |
| 次操作 | 未回収 claim がある間は新規 launch を拒否。回収確定（`recovered`）後にのみ readmit。rebuild は所有・許可・消失確認・残予算を全て要求（下記 quit/close と同じ rebuild.ts ゲート）。 | `refuses reentry while recovery is in flight` 等 | automated test |

## call（通常操作）

| 側面 | 実装 | 試験 | 証拠 |
| --- | --- | --- | --- |
| 観測 | supervision monitor が tick 毎に blocking window を `DIALOG_TAXONOMY` で分類し、`pendingRequests` を execution store から投影（#507）。contention class は in-flight request と transport を注釈（#41）。観測不能は degraded/blocked/unknown に倒し、正常扱いしない（#338 監査の不変条件）。 | `test/panels/taxonomy.test.ts`、`test/supervision/` | automated test + 部分実機 |
| 予防 | `operation-policy.ts` が副作用 class を固定（`read-only` / `verified-retry` / `unknown-side-effect`）。UNKNOWN は再送しない。one-in-flight serialization が second-script dialog の実原因を予防。expected-modals は session 毎の明示登録のみで、既定は全て従来分類。 | `test/driver/` operation-policy 系、expected-modals test | automated test |
| 復旧 | timeout 時の GUI fallback（`src/driver/recover/`）: 計測済み allow-list のみ press、session scope を外れない、timed-out 操作は決して再送せず元の result を待つ。分類は `anomaly.ts`（known-safe-modal / expected-modal / human-required / unpressable / unknown-modal→quarantine / process-gone / host-unresponsive / comms-lost / host-busy / cep-anomaly）。 | `test/driver/recover/`、recovery-continuation test | automated test |
| 期限 | 操作 budget は `timeoutMs`（既定 30s）。公開経路（`session.call` が `operationStart` を刻む bounded call）は `waitCutoff` が settlement 分の headroom を budget 内に予約するため、receipt は budget 内に収まる。timeout 後の結果待ち `recoveryGraceMs`（既定 60s）は recovery が構成された session のみで、recovery 未構成の経路では消費されない。`elapsedMs` は budget+事後検査を正直に報告し、unbounded `driver.call` では timeout 後の host-condition census を含む。#687 実機で 3s budget→20.4s の event-loop 飢餓を観測し、観測の worker 化でこの経路の飢餓を解消（automated test で固定。実機再測定は未実施）。 | `test/api/operation-timeouts.test.ts`、`test/supervision/worker-probe.test.ts` | automated test + verified on real host（#682 run8: TimeoutError・dispatch 1 回・late result・session 継続） |
| 残存 | timed-out request は `timed-out`/`unknown` で pending に残り、late result は outbox に着地して requestId で join 可能（#682 O-e）。trace.jsonl に durable 記録。回復不能は quarantine + 理由を返し待ち続けない。 | operation-timeouts、supervision state test | automated test + 実機（unqualified） |
| 次操作 | timeout 後の same-generation window では後続 dispatch（read・mutation・quit を含む）は timed-out gate が自身の deadline 内で late result を待ち、未証明なら `A8N-TMO-001` で not-sent 拒否（#693）。late result が着地すれば host 接触なしで gate が解けて通常応答（実機では `version()`/`compNames` が timeout 後に正常応答 — 当時は gate 前の契約。現行は result 着地が前提）。UNKNOWN は再送せず、後着 result と別要求を requestId で区別。 | timed-out-hold test、operation-timeouts、#192 の所有権 lifecycle test | automated test + 実機（unqualified、旧契約の観測） |

## quit / close / terminate

`ae.close({ timeoutMs })` は、録画の確定、許可された quit、接続終了の確認、trace の待機に一つの単調時計の予算を使う。`timeoutMs` を指定しない場合は従来の期限で動く。期限内に決まった結果や未保存変更の拒否はそのまま返す。予算切れまでに quit の引き渡しを試みていなければ `delivery: "not-sent"`、試みていれば `"unknown"` として、`AfterEffectsError` の `recovery` に `state: "unrecovered"` と `reentry: "blocked"` を返す。原因は `TimeoutError`。期限切れで待機を終えた後から quit を送ったり、同じセッションで再試行したりしない。attached セッションは AE を終了せず、transport が対応していれば接続だけを解放する。

同じセッションを複数の呼出元が閉じようとしても quit は一度だけ送る。後続の呼出元の期限が先に切れた場合は、その待機だけを終え、先行する終了処理は中断しない。

この期限は呼出元の待ち時間に適用され、対象の強制停止や独立した回収は保証しない。Node のイベントループを占有する同期処理や、停止通知に従わない独自 transport は中断の対象外となる。期限切れを回収済みとして次のジョブを許可しない。

| 側面 | 実装 | 試験 | 証拠 |
| --- | --- | --- | --- |
| 観測 | `close()` は quit 直前に所有権を再検証（同一 process・in-scope のみ）。未保存変更は `UnsavedChangesError` で正直に拒否し、`unsavedChanges: "discard"` のみ通過。quit ack 喪失は supervision が quarantine し `HostQuarantinedError.quitLoss` が delivery/target を構造化（#686）。 | close/quit 系 api test、quit-loss 回帰 test | automated test + 実機観測（#682 run6-8 で quitLoss 記録） |
| 予防 | 既存・attached・帰属不明の AE は終了しない。所有権 (`owned`) のみが quit を許可。自動で未保存破棄・修復選択・送信を承認しない（taxonomy の human-required class）。 | api close test、taxonomy test | automated test |
| 復旧 | quit 成功後の非クリーン終了は `AppStates` scrub で次回 launch の modal ループを防ぐ（#466）。verified rebuild は所有・許可・消失確認（fresh census で pid+start identity 消失）・残予算を全て要求し、relaunch 後に所有権を再検証（`src/api/lifecycle/rebuild.ts`）。 | session-rebuild test、modal-rearm 実機検証 | automated test + verified on real host（#466） |
| 期限 | quit は `quitTimeoutMs`（既定 10s）で bound — timed-out gate の late-result 待ちもこの budget 内（#693、`LaunchOptions.quitTimeoutMs` で調整可）。teardown は body timeout+30s margin・最低 30s。rebuild は monitor/予算の範囲で有限。 | quit-loss test（budget 起因の ack 喪失を fixture で再現）、timed-out-hold test | automated test |
| 残存 | quitLoss evidence、quarantine record、scrub evidence（失敗は evidence に残すが terminate/rebuild を失敗にしない）。unverified close は次の launch を発行しない（#682 O-e の zero-C 判定）。 | rebuild/quit-loss test | automated test + 実機（unqualified） |
| 次操作 | verified close → fresh launch で正常復帰（実機 C leg）。unverified quit → ownership は quarantine に残り、reconciliation なしに新規 launch 不可。所有下でのみ #636 の管理契約へ回収を渡す。 | rebuild gate test、oracle `evaluateU4Legs` | automated test + 実機（unqualified） |

## ダイアログ分類の区別（#693 受入の個別項）

| 区別 | 現行の扱い | 分類先 |
| --- | --- | --- |
| ディスクキャッシュ容量警告 vs 実際の空き不足/書込失敗 | 本文がキャッシュの設定容量に対する空き容量不足を示す場合のみ `after-effects-disk-cache-warning`（report-only・policy evidence）とする。[#722 の保存画像の転記](cua-backend.md#classify-a-saved-modal-offline) は文言の根拠であり、操作の根拠ではない。ENOSPC / EDQUOT による書込失敗は別扱いとし、`StorageShortfallError` が path・実測 free bytes・「retry 不可」を報告する（#696）。キャッシュ削除・設定変更・必要量の推定は行わない。 | taxonomy + storage-diagnostic test | automated test |
| crash repair vs 復旧プロジェクト vs プロセス消失 | `after-effects-crash-repair`（human-required, A8N-SEC-001）/ `after-effects-crash-recovery-project`（human-required, A8N-AE-012）/ `process-gone` anomaly は別 class・別 code で区別済み。修復選択・未保存破棄は自動承認しない。 | taxonomy / anomaly.ts |
| スクリプト例外応答 vs ネイティブエラー表示 vs 進捗表示 vs 二重起動警告 | script-error（human-required, A8N-AE-010、line/message を extract）/ script-progress（report-only）/ second-script（human-required, contention 注釈）は区別済み。**ネイティブエラー表示・二重起動警告は未観測 — 既知 class に一致しなければ unknown → A8N-SEC-001 quarantine（fail-closed）**。捕捉可能な例外は元の位置・原因を返す（script-error の extract）。 | taxonomy |
| AX不可視・未知modal・監視不能・回復停止・event-loop 飢餓 | AX-invisible modal は census frame で 2 連続観測して blocking 化（#321）、起動 grace あり（#322）、真の AX-invisible は delayed detection が既知の死角。BirthPrefs modal（AX不可視・RunModal park）は #466 scrub + readiness timeout で対処。未知 modal → quarantine。監視不能は `monitor-lost`/degraded で fail-closed。回復処理自体の停止は tick 例外を飲み込み heartbeat staleness で検出（`monitor.ts`）。event-loop 飢餓（同期 OS 観測が loop を占有）は #687 の worker 化で観測経路から除去 — automated test 範囲の確認であり、実機再測定は未実施。 | gui-probe.ts, monitor.ts, worker-probe.ts |

## 故障注入による旧版/修正版の対応（通常公開経路）

| 経路 | 旧版の失敗 | 修正版の保証 | 試験 |
| --- | --- | --- | --- |
| call timeout | 3s budget 指定でも event-loop 飢餓で 20.4s 後に返却（#682 run8 実測） | worker thread 観測で bounded 経路の receipt は budget 内（waitCutoff の settlement 予約）。公開 `ae.call` 起点・実 supervision 配線・同期停止 worker で単調時計 ≤3000ms・送信数1・UNKNOWN 保持を外部計測（+500ms slack なし）。unbounded `driver.call` は timeout 後の診断 census を含み `elapsedMs` が budget+事後検査を正直に報告。dispatch 1 回・late result・session 継続 | `test/supervision/` worker-probe test（driver dispatch + 公開 `ae.call` の strict budget）、operation-timeouts test |
| quit ack 喪失 | quarantine のみで構造化証拠なし、close() が理由不明の `HostQuarantinedError` | `quitLoss` が delivery/target を構造化し、oracle が zero-C を fail 判定 | quit-loss test、`evaluateU4Legs`（run8 legs replay） |
| 観測 worker 世代交代（#687 監査） | 期限切れ drop → 次 worker 起動後に旧 worker の遅延 `exit`/`error` が無条件で `#dropWorker` を呼び、新世代の worker と pending を停止し得た | `exit`/`error` は `this.#worker === worker` の現行世代のみ drop。**terminate 要求 ≠ 終了確認**: drop は `terminate()` を要求するだけで、worker の消滅は `exit` event で確認される。**同期 helper 残存**: wedged worker の thread は terminate 完了まで残存し得るが、event loop は既に解放済みで caller の deadline を侵さない | stale-generation 負例 test（旧コードで fail を確認）、公開 `ae.call` 起点 + `supervisionStart` seam の実 supervision 配線 + 同期停止 worker で 3s budget を単調時計外部計測（≤3000ms、送信数1、UNKNOWN 保持、診断 census なし） |
| same-generation timed-out の二重 dispatch window（#693 監査） | timed-out record は UNKNOWN-hold・read 免除の対象外で、`finally` が `#inFlight` を解放した直後、先行 script が host 内でまだ実行中の間に後続の mutation/version probe/quit が同一 engine へ二重 dispatch され得た | 各 `#call` が dispatch 前に timed-out record を検査し、自身の deadline 内で outbox の late result を待つ。着地 envelope は local evidence として採用（`session.late-result`、元 request は再送しない）、未証明なら `TimedOutRequestHoldError`（`A8N-TMO-001`）で明示的 not-sent 拒否。host census は呼ばず、結果不着なら rebuild まで fail-closed | `test/ops/timed-out-hold.test.ts`（hang→timeout→read/mutation/quit 拒否→late result で解除→非再送）、公開 `ae.call` 経路の strict-budget test 更新 |
| spec load / CLI exit（ae-test #201） | spec import 無制限・report 出力後に process 残留を検出する経路なし | per-file spec-load bound、phase timing、exit watchdog（interrupt 経路は意図した exit code を保持） | ae-test config/lifecycle/runner test、`scripts/oneshot-measure.mjs` 10/10 |
| launch 失敗時の trace | `TraceWrites` の queued append が rm と競合（attach/rebuild flake） | 失敗経路でも settle 前に drain（#680） | attach/rebuild test |

## 未確認・gap（実機 qualified lane 認定待ちを含む）

- **#717 の検証範囲は fake/mock のみ**。公開入口での実機拒否、スクリプト例外後の `version()`、監視タイマーの解放、終了待機の期限切れを確認対象とする。実際のディスク枯渇、OS 側の異常表示、観測不能時の独立回収、プロセス残存ゼロはこの試験では証明しない。実機資格と U4/U5 の実測は **BLOCKED / NOT_RUN**。
- **disk-full/ENOSPC 診断は #696 で実装済み、#704 で session 書き込み経路へ展開済み**（実ディスク満杯の実機再現は未実施 — errno 注入の automated test のみ）。`writeOrStorageError`/`writeOrStorageErrorAsync`（`src/platform/storage-diagnostic.ts`）が trace append・request store・evidence・launch/dispatcher provenance・session activations・script 配送・native/dispatcher channel・session diagnostics bundle・recovery evidence・runner state/artifacts・supervision state/lease・attempt ledger・teardown report・workspace staging・GUI lease・darwin state registry・Windows session channel/capture/worker 書き込みをカバーし、既知の payload は `writeBytes`（実バイト数）として報告される — `freeBytes`（実測）と混同しない。async 診断は `STORAGE_DIAGNOSTIC_BUDGET_MS` で bounded、判定不能は `freeBytes: null` の有限応答。公開面では `contextualise` が `StorageShortfallError` を `AfterEffectsError`（code `ENOSPC`/`EDQUOT`、storage 向け next-actions、blind retry なし）に写像し、driver constructor の session manifest/staging 書き込み失敗も同じ契約を通る。`test/session/storage-shortfall.test.ts` が通常入口（`AfterEffects.launch`・`ae.openProject`・`openRebuiltSession`）への ENOSPC 注入で launch/dispatch/rebuild 各 1 回・送信 0・回復後成功・trace 障害時の結果保持を固定。残る gap は「必要量」閾値の実測と、cli/extension build・testing target receipt・admission fixture lease・fake-ae 内部書き込みなど session 外の経路。
- **disk-cache dialog の本文は未捕捉**: matcher は disk-cache 文言を要求するため、実 dialog がその文言を含まなければ unknown → quarantine に留まる（fail-closed で安全側）。実機で本文を捕捉して class を実測化するには qualified lane または unqualified lane での観測記録が必要。
- **ネイティブエラー表示・二重起動警告は未観測**: class 未登録。観測されれば taxonomy 追加の余地あり。現状は unknown → quarantine。
- **supervision の fail-closed gap（#338 監査より）**: win32 dispatcher session、native-channel session（両 OS）、win32 detached supervisor は monitor 未起動で `unavailable`。誤対象操作ではなく監視欠落側の gap。
- **実機再検証**: #321/#322/#323/#324/#329/#330/#406 の修正は automated test + 一部実機観測済みだが、qualified lane での網羅的再検証は #675 に別記。観測不能は未確認扱い。
