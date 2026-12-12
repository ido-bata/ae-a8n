# 現行実装突合 — resilient-operation-control

- Issue: [#492](https://github.com/ido-bata/ae-a8n/issues/492)（parent [#337](https://github.com/ido-bata/ae-a8n/issues/337)）
- 基準 SHA: `ef8367969ac71fcf032bb5cc07cc83f9284cb965`（`release-0-7-0` HEAD、PR #491 merge 後、2026-11-30 時点）
- 対象正本: [spec.md](spec.md) / [plan.md](plan.md) / [goal.md](goal.md)
- 方法: plan §1 の各資産について現行コード・Spec/ADR・Issue/PR・証跡を直接突合した。未確認の実装の存在・欠如は断定せず、「未確認」と明記する。file:line は基準 SHA 時点のもの。

## 1. 突合表

### 1.1 ADR-0005 / gui-supervision / supervision core（#280/#281/#285/#295/#450）

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| 観測専用 monitor・単一 writer | `src/supervision/monitor.ts:133-392`（tick→probe→machine→publish→heartbeat、2s interval `monitor.ts:98`）、`src/supervision/lease.ts`（monitor lease: pid+pidStart+heartbeat+TTL、takeover、ambiguous refuse） | ADR-0005 §3、spec §Durable shared state | automated test + real-host（RC 各 attempt） | **維持**。観測専用・lease 単一 writer・heartbeat は spec §3.1 Observation Store の単一 writer と一致 | 維持 |
| durable state schema/freshness | `src/supervision/state.ts`（`ae-a8n.supervision/v1`、atomic publish、read 時 heartbeat 再評価で `monitor-lost`）、`src/supervision/types.ts` | spec §Durable shared state、US2 | automated test | phase は単一 enum（`running/blocked/recovering/resumed/needs-human/quarantined`）。spec §3.1 は「単一 enum を全能力の真偽に利用しない」独立軸（process identity / ownership / isolation / authorization / readiness・transport / observation / hygiene / requests・outcomes）を要求 → **変更**: 独立軸の schema 追加が必要。`observationHealth` は既に独立軸として存在 | 変更 |
| 観測 revision / epoch / fencing | **存在しない**。state doc に revision・session epoch・fencing token がなく、lease 失効後の旧 writer 書き込みは heartbeat staleness で間接検出されるのみ（`state.ts:225-249`） | spec §3.1「観測revisionと発行元、鮮度、期限」「writer交代・lease失効後の旧writer書き込み…を拒否」 | — | **新規**: revision・epoch・fencing が IMPL-1 の中核差分 | 新規 |
| 実行中の通知・購読 | **存在しない**。実行側は `AeDriver.#supervision.report()` を 1s 周期で poll（`driver.ts:398` `SUPERVISION_POLL_MS`、`:1724-1752` `#invokeBlockWatch`、`:1814-1843` `#awaitResult` early-recovery）。invoke 中の abort 早期化は実装済み | spec §3.2「実行中の通知」: イベント通知または期限内短周期購読、revision 更新・lease 失効・鮮度超過・対象消失を待機解除入力に | automated test | 通知機構・revision・世代結合・検出→再評価の有限予算は **新規**。現行の 1s poll + report() 全量読みは骨格として再利用可能 | 新規（既存 poll を拡張する形が自然） |
| pendingRequests の権威 | monitor が driver の `pendingRequests()` callback を tick で merge（`monitor.ts:293-296`）、rebuild は `setPendingRequests`（`monitor.ts:243-246`）。execution 側の事実が observation store に同居 | spec §3.1: Execution & Lease Store を別権威にし、両 store を session epoch・request ID で結合 | — | **変更**: 現在は monitor が execution 事実の唯一 writer。spec は実行側 writer を別途定義し monitor は観測事実のみ書く。pendingRequests/in-flight/UNKNOWN の記録場所を再配置する設計が必要 | 変更 |
| detached supervisor | `src/supervision/plan/detached.ts`（macOS のみ、observation-only、同一 lease） | ADR-0005 addendum #295 | real-host | Windows detached は follow-up（`detached.ts:29-36` に明記）。spec は daemon 前提にしない → **維持**、Windows は別 lane | 維持 |
| supervision trace | `src/supervision/observe/session-trace.ts`（transition/health/next-actions の change のみ記録） | spec §API/CLI、FR-07 | automated test | FR-07 の「操作ID・世代・時刻・期限との結合」は request ID 結合が未整備（`evidence/correlate.ts` は trace row の requestId を optional 扱い）。**変更**: 世代・request ID の一貫付与 | 変更 |

### 1.2 ADR-0003 / execution-model / driver core / script-invocation / #487

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| request envelope / deadline / 結果照合 | `driver.ts:1272-1517`（`#call`/`#settle`）: envelope v1 `{id,method,params,timeoutMs,session}`、deadline が invoke+result wait を包含、abort、result file polling（10ms→100ms backoff、`protocol/workspace.ts:16-17`）、timeout→`#recoverAndWait`→late result grace（`recoveryGraceMs` 既定 60s `driver.ts:480`） | ADR-0003「Timeouts never retry unknown host actions」、execution-model | real-host 全行程 | **維持**。結果 envelope + late-result 照合は FR-04 の基盤 | 維持 |
| retry/effect class | `src/driver/recover/operation-policy.ts`（`read-only`/`verified-retry`/`unknown-side-effect`、既定は保守的）。trace の `result.retryClass` に記録（`driver.ts:1501`） | #342、US-A2 | automated test | spec §3.2 は effect class に加え **資源・依存関係・effect scope の宣言**（target/session/shared-resource）を要求し、UNKNOWN の継続条件を scope 別に定義 → **変更**: scope 宣言と継続判定ロジックは新規 | 変更 |
| supervision 早期 trigger | `#invokeBlockWatch`（invoke 中に blocking phase で abort、`driver.ts:1724-1752`）+ `#awaitResult` の early recovery（`:1814-1843`、wait あたり 1 回） | #285/#296 | real-host | spec §3.2「実行中の待機は監視と連携し、単なる timeout 満了待ちにしない」は部分的に達成。通知ベース化・再評価予算は 1.1 の新規項目に依存 | 部分達成 |
| vmmap awaitScriptable（#487/#485） | `script-invocation.ts:437-470,1248,1305`：Scripting.plugin map の tri-state（loaded/not-loaded/unknown）、連続 loaded 確認、unknown grace ≤ min(15s, budget/2) | #485 | real-host smoke | spec §3.3 の指摘どおり **map は handler 登録完了を単独で証明しない**。初回投入の安全性は PoC-B で検証し、危険な見切り送出は代替とともに撤去 → **要 PoC-B 判定** | 要検証 |
| bootstrap/entry script | `src/driver/bootstrap.ts`（per-invocation entry、staged host script、trust folder） | execution-model bootstrap gate | real-host | dispatcher/native-channel の bootstrap 前提を transport 別に整理するのは PoC-B/D の範囲。**維持** | 維持 |
| 経路選択・fallback | **存在しない**。session は 1 transport に bind され、代替経路への切替機構なし | spec §3.2 step2「同じ目的・意味・安全境界を満たす別経路へ切り替える」 | — | **新規**: Operation Control の候補経路評価・切替は IMPL-1/2/3 の中核 | 新規 |
| readiness の経路別定義 | readiness は「probe が ExtendScript に応答」に集約。GUI 観測・bootstrap・transport handshake・workload 前提の分離なし | spec §3.3「Process identity、GUI観測、bootstrap投入条件、transport handshake、workload前提を区別」FR-05 | — | **変更**: 単一 readiness を経路別前提へ分解。GUI 不要操作に window 出現を要求しない設計が必要 | 変更 |

### 1.3 #321/#451/#462 / gui-recovery / window-census / dialog-taxonomy / native helper / evidence

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| census（CGWindowList） | `src/platform/darwin/observe/window-census.ts`（python3 ctypes、session-scoped） | #451/#462 | real-host | 独立経路として存在。**維持** | 維持 |
| AX 観測 | `gui-recovery.ts` `LIST_WINDOWS_SCRIPT`(:558) + `MacGuiProbe`（`gui-probe.ts`）: pid 帰属（#330）、axSuspect 5min grace（#322）、unaccounted confirm 2obs（#321）、foreign/unmatched 除外 | gui-supervision spec §Observation | real-host（attempt-7/8 で AX outage を観測） | AX 単独依存は dossier §8-1 の指摘どおり。**変更**: census+process 診断+capture+OCR を独立可用性・鮮度・原因候補として保持する Observation 軸が必要 | 変更 |
| capture | `MacGuiRecovery.captureWindowById`（`screencapture -l`、window 単位）。`screenshotLooksReal`(:1950) は **file size > 0 のみ**で画素統計なし | #462、gui-evidence | real-host | spec/PoC-A は暗転（black frame）の画素統計的検出を要求 → **変更**: 画素統計・ScreenCaptureKit 等の比較は PoC-A | 変更 |
| OCR | `src/platform/darwin/observe/ocr.ts`（tesseract bounded subprocess、言語正直性、timeout kill） | ADR-0009、dialog-perception spec | spike 証跡 `docs/evidence/dialog-perception/` | 観測のみに限定（判断経路にしない）は spec 適合。**維持** | 維持 |
| dialog perception substrate | `src/platform/darwin/observe/dialog-perception.ts`（AX∪census union、`readDialogSurfaces`、pixel read budget 8、unreadable 正直記録） | dialog-perception spec（implemented） | automated test + fixture | **維持**。spec §3.4 の「撮影・OCR を組み合わせる観測」と整合 | 維持 |
| 非 AX target resolver | `src/panels/resolve.ts`（PanelLocator→PanelTarget、census 帰属・frame 照合・曖昧拒否）+ `windowops/resolve.ts`、`src/workspace/resolve.ts` | panel-interaction spec | automated test | spec §3.4 の複合根拠（pid・window identity・要素/視覚アンカー・幾何・DPI・遮蔽・focus）のうち **遮蔽・focus・視覚アンカーは未整備**。**変更**: PoC-C-1/C-2 の対象解決強化 | 変更 |
| 実入力基盤 | `src/input/`（taxonomy/gate/focus-proof/cleanup/capabilities）+ `scripts/isolated-session/input-*.swift`（CGEvent/NSPasteboard/TIS helper）。darwin adapter は helper 呼出のみ、gate は fail-closed | ime-input spec | **real-host 部分実証**: `docs/evidence/ime-realhost-2026-11-28/`（W1 session-stream TextEdit 挿入 VERIFIED、focus proof、foreign AE 非干渉） | spec §3.4 Foreign Focus Yield（focus 割込みで新規入力中断・自前押下のみ解放・`BLOCKED_FOREIGN_FOCUS` 型付き離脱・無断再前面化 0）は **部分実装**: focus-lost abort は `src/input/focus.ts` にあるが、押下状態の選択的解放・drag/IME 中断 cleanup・typed result の完全な契約は要確認 → **変更** | 変更 |
| mutation lease + audit | `src/platform/darwin/desktop/gui-lease.ts`（session scope lease、audit log、fail-closed） | ADR-0004、gui-supervision | real-host | **維持** | 維持 |

### 1.4 #458 / launch-provenance / terminate / rebuild / #466/#477

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| spawn provenance | `src/driver/hosts/launch-provenance.ts`（`spawned`/`ready` phase、atomic、live census 再証明が権威） | #458 | real-host | **維持** | 維持 |
| terminate | `src/api/lifecycle/terminate.ts`: permit `terminate-owned-host`、provenance、census 再証明、graceful-first+force opt-in、disappearance proof、AppStates scrub、monitor lease 下で `process-gone` 記録 | #340、spec US5/§Recovery | real-host | spec §3.5 と整合。**維持** | 維持 |
| rebuild | `src/api/lifecycle/rebuild.ts`: supervision `process-gone` gate、lease free/expired、provenance、census、Aqua session、relaunch、ownership 再証明、transport restage（#313 dispatcher activations）、pending request reconcile（UNKNOWN 保持） | #286/#313 | real-host（attempt-7 で quit-block 解消経路を実証） | **維持**。spec の「terminate と rebuild は別操作、消失証明後のみ rebuild」を厳密に実装済み | 維持 |
| AppStates 管理 | `src/platform/darwin/state-registry.ts`（scrub/sweep、#466/#477） | #466/#477 | real-host + negative control | spec §3.5 の「終了・環境の予防的管理」の核。**維持**。Golden profile・cfprefsd 書戻し・認証領域の扱いは PoC-E で確定 | 維持（PoC-E へ） |
| dirty shutdown 予防 | #443（quit fail-fast + HostQuitTimeoutError）、#464（untitled window）、#471（invalid-object guard）、#481（quit-blocking modal 分類+recovery） | — | real-host | **維持**。spec §3.5「通常終了を一つの lifecycle として設計」の一部として統合余地あり | 維持 |

### 1.5 script-invocation / dispatcher / native-channel / host/a8n.js

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| UNKNOWN 非再送 | 全 transport で「timeout = UNKNOWN、request file は claimed/unclaimed のまま、driver は resend しない」（`dispatcher-transport.ts:29-31`、`native-channel.ts:290-303,921-937` requestId single-use + claimed marker） | execution-model、ADR-0003 | real-host + automated | **維持**。FR-04 の基盤 | 維持 |
| request ID / 結果真正性 | envelope `id` + outbox result file + `parseResultEnvelope`。native-channel は token（same-user 認証ではないと明記 `dispatcher-transport.ts:26-28`）。署名・真正性証明は file channel 前提でなし | ADR-0003 trust boundary | — | spec FR-04「権威ある readback でのみ照合」は充足。request ledger の durable 化（再起動を跨ぐ照合）は **変更** | 変更 |
| session 結合 | envelope `session{id,require/adopt}`（`driver.ts:1294-1303`）、dispatcher heartbeat `instance` binding + version pin + staged host sha256（`dispatcher-transport.ts:134-154`） | ADR-0003 addendum #145 | real-host | **維持**。spec の「session epoch と provenance 参照を両 store で結合」の epoch 部分は新規 | 維持（epoch は新規） |
| host script | `host/a8n.js`（ES3、dispatch table、quit/close、invalid-object 耐性 #471） | bridge rules | real-host | **維持** | 維持 |
| 統一 operation contract | **存在しない**。method ごとの暗黙契約のみ | spec §3.2「各操作について目的、必須能力、候補経路、effect class、対象、認可、結果oracle、時間・試行予算を定義」 | — | **新規**: Operation Control 層（IMPL-1）が公開契約として必要 | 新規 |

### 1.6 #343〜#346 / Plan B specs / src/{panels,input,workspace,windowops,dragdrop,evidence,...}

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| panel 縦切り | `src/panels/`（controller/gate/resolve/types/docked）+ `src/api/dialogs/panels.ts`。resize/restore は window-ops AX vehicle（#358）、capability advertise 修正（#445） | panel-interaction spec | automated test + real-host 部分（#357 direct-AX vehicle 実証） | spec §3.4 の panel 対象解決は AX 依存が残る。非 AX 経路（capture+OCR+視覚アンカー）は PoC-C-1/C-2 | 部分達成 |
| 実入力・IME | `src/input/` + swift helpers + `src/api/scene/input.ts`。Tier1a CDP / Tier1b OS IME / Tier2 ScriptUI の区別は #376 evidence record で固定 | ime-input spec | **real-host**: `ime-realhost-2026-11-28`（W1 VERIFIED、W0 witness は delivery oracle のみ、Tier2 は部分） | spec §3.4/PoC-C-2 の oracle 要件（変換・確定・取消・状態復元・foreign 割込み負例）の網羅は未完。**変更**: 残り Tier の実証と Foreign Focus Yield 完成 | 部分達成 |
| workspace/AE 固有操作 | `src/workspace/`、`src/windowops/`、`src/comp-view/`、`src/effect-controls/`、`src/timeline/`、`src/contextmenu/`、`src/filedialog/`、`src/projectdialog/`、`src/menus/`、`src/renderqueue/`、`src/dragdrop/`（#422 CGEvent/NSDraggingSession、#427 element-drag） | workspace-editing spec | automated test + real-host 部分（drag-drop-422、element-drag-427 evidence） | spec の対象列挙のうち実利用シナリオ単位の縦切りは継続中。**変更**: 各 slice の real-host 到達度を #345 子 ticket で追跡 | 部分達成 |
| 証跡 | `src/evidence/`（recording、stills、render、correlate、consumer）、`src/api/scene/record.ts`、`render-evidence.ts`。dual-clock correlation（#377） | gui-evidence spec | real-host 部分 | spec FR-07 の「同一 run の trace・request・時刻・対象への結合」は correlate で骨格あり。request ID の trace 第一級化・世代結合は **変更** | 部分達成 |
| 下流 consumer | ae-devtools #425/#426、ae-test #142-#145 は別 repo の open Issue。本 repo からは公開 API 面のみ確認可能 | #337 delivery graph | — | **未確認**（本突合の範囲外、G5 で実証） | 未確認 |

### 1.7 #431〜#436 / ADR-0008 / release-acceptance

| 項目 | 現行実装 | 既存契約 | 証跡 | spec との差分 | 判定 |
| --- | --- | --- | --- | --- | --- |
| 受入契約 | `specs/release-acceptance.md`（draft）、ADR-0008、`src/api/guarantee-boundary.ts`（capability→matrix 投影）、`scripts/verify/acceptance-metrics.js`、`scripts/verify/evidence-gate.js` | #431/#435 | — | spec は「採用方式確定後にシナリオ・判定軸・性能予算を反映」と明記 → **変更**: PoC 結果確定後に SLO/予算を固定 | 変更（時期尚早） |
| attempt ledger / 証跡 | `docs/evidence/release-0-7-0-rc*/`（run-1〜attempt-8 + s17）、各 harness 保存 | #432-#434 | 全試行記録済み | **維持**。#436 は AX outage で中断、S1 streak 10 は attempt-7 で達成 | 維持 |
| 性能 baseline | dossier §6 の step timing（r7 p50 attempt 22s、launch 6s） | plan §3 初期目標 | real-host | plan §3 の暫定予算は未固定。**変更**: 操作別 SLO は方式採否後・受入前に固定（goal §3） | 未確定 |

## 2. FR 対応の現状評価

| FR | 現状 | 主な根拠 |
| --- | --- | --- |
| FR-01 通常経路の共通契約 | **部分**。driver の settle/recovery/nextActions は通常経路だが、操作ごとの前提・期限・候補経路・oracle・予算を定義する Operation Control 層は未実装。Skill 非依存の nextActions は #341 で達成済み | `driver.ts`、`supervision/next-actions.ts` |
| FR-02 部分劣化の局所化・経路選択 | **部分**。観測劣化は `observationHealth=degraded` で正直に報告され、invoke 早期 abort・early recovery はあるが、能力別の可用性軸・代替経路切替・有限の経路選択は未実装 | `gui-probe.ts` degraded、`monitor.ts` |
| FR-03 所有権・隔離・認可の独立 | **概ね達成**。ownership/authorization/isolation は分離済み（ADR-0003 addendum、terminate permit、panel/input gate）。foreign focus の完全な Yield 契約は部分的 | `api/terminate.ts`、`panels/gate.ts`、`input/gate.ts` |
| FR-04 UNKNOWN 非再送・照合 | **達成（基盤）**。全 transport で非再送、late-result 照合、retryClass 分類済み。effect scope 別の継続条件は未実装 | `operation-policy.ts`、`dispatcher-transport.ts`、`native-channel.ts` |
| FR-05 readiness の経路別前提 | **部分**。bootstrap→transport readiness の循環回避はあるが、経路別前提の分解・初回投入 gate の安全性証明は PoC-B 待ち | `script-invocation.ts` awaitScriptable、`bootstrap.ts` |
| FR-06 非 AX 観測・入力の共通基盤 | **部分**。census/capture/OCR/dialog-perception/input helpers は存在するが、能力別可用性としての統合・実 GUI への適用範囲は PoC-C 依存 | `dialog-perception.ts`、`input/`、`windowops/` |
| FR-07 証跡結合 | **部分**。trace/session-trace/evidence correlate はあるが、操作ID・世代・時刻・期限の一貫結合は未完 | `session-trace.ts`、`evidence/correlate.ts` |
| FR-08 共有環境での許可操作継続 | **部分**。foreign AE 非干渉は ime-realhost で実証済み。focus 割込み時の譲歩・無断再前面化 0 の完全契約は部分的 | `ime-realhost-2026-11-28`、`input/focus.ts` |
| FR-09 性能・再現性の分離評価 | **部分**。attempt ledger・guarantee matrix・teardown verdict の基盤あり。操作別 SLO 未固定 | `release-acceptance spec`、dossier §6 |

## 3. PoC 分解提案（plan §2 → 独立 Issue）

既存 Issue の再利用を優先し、重複を作らない。いずれも macOS 先行、Windows は独立 lane。

| PoC | Issue | 既存再利用 | 依存・備考 |
| --- | --- | --- | --- |
| PoC-A（AX flapping・capture 暗転・対照観測） | [#494](https://github.com/ido-bata/ae-a8n/issues/494)（macOS） | #321/#322/#330/#451/#462 の知見を前提事実として参照。#288（real-host matrix）の一部として位置付け可能 | 独立。少数試行+軽量 RTT。TCC/署名/CDHash・GUI session・census・画素統計・capture API・sample を記録 |
| PoC-B（bootstrap・初回投入・vmmap tri-state の限界） | [#495](https://github.com/ido-bata/ae-a8n/issues/495)（macOS） | #485/#487 の実装と dossier §8 を前提。#276（dispatcher activation 自動化）と隣接 | 独立。in-AE startup script / dispatcher 事前 activation / native-channel 初期化 signal / 準備完了 handshake を比較 |
| PoC-C-1（AX 非依存の既知 modal・文字付き panel 入力） | [#496](https://github.com/ido-bata/ae-a8n/issues/496)（macOS） | #343 T002（panel PoC）、#462 substrate、#357（direct-AX vehicle） | A/C の該当契約。撮影不能・曖昧対象・座標不一致・部分入力の負例を含む |
| PoC-C-2（非テキスト UI・実 OS IME・Foreign Focus Yield） | [#497](https://github.com/ido-bata/ae-a8n/issues/497)（macOS） | #344 配下、#371-#376（実装済み）、#379（ime-realhost 実施済み） | 既存証跡で判定可能な範囲を先に評価し、不足分のみ実機。Tier1a/1b/2 を別判定 |
| PoC-D（transport 比較・D1〜D3 第一関門） | [#498](https://github.com/ido-bata/ae-a8n/issues/498)（macOS） | #127/#146（dispatcher/native-channel）、#294/#295（attestation/detached） | D1（生存と閉塞の区別）→D2（modal 解消後の無再起動疎通）→D3（request ID 結合の重複防止・結果回収・UNKNOWN 非再送）の順で判定 |
| PoC-E（dirty 終了→起動循環・profile 管理） | [#499](https://github.com/ido-bata/ae-a8n/issues/499)（macOS） | #443/#464/#466/#477/#481（個別対処済み）、isolated-ae spec | cfprefsd 書戻し・共有参照・認証領域の区別を実測。共有環境は非破壊のみ |
| Windows lane | [#500](https://github.com/ido-bata/ae-a8n/issues/500) | #282/#283/#316/#323/#324/#329/#483 | macOS PoC の契約を移植。未検証を PASS にしない。実機 lane 未確保は blocker として明示 |

## 4. Proposed→Accepted の自己評価

spec §5 の昇格条件「現行資産との突合、技術選定、既存正本への確定差分を記録」を本書で充足した。残る条件は 2026-11-30 に全て解消済み:

1. ~~**PoC-A〜E の Go/No-Go/Pivot 記録**~~ → #494〜#499 で実施・close、採否は [decisions.md](decisions.md) §1 に集約。
2. ~~**確定差分の正本反映**~~ → IMPL-1〜5 を独立 Issue に分解、確定差分は [decisions.md](decisions.md) §2/§3 に記録し対象正本を明示。
3. ~~**独立軸 schema・epoch/fencing・通知・effect scope・経路選択の設計確定**~~ → [decisions.md](decisions.md) §2 で確定。

Accepted は技術設計の確定であり、実用性受入・公開承認ではない（spec §5、goal §5）。

## 5. 未確認事項（断定しない）

- ae-devtools / ae-test 側の consumer 実装状況（別 repo、#425/#426/#142-#145 は open）。
- `src/input/` の Foreign Focus Yield が spec §3.4 の全要件（押下解放・drag/IME 中断・typed result）を満たすか — focus-lost abort は確認したが、選択的キー解放と `BLOCKED_FOREIGN_FOCUS` の完全な契約は未精査。
- native-channel の request result の真正性（file channel 前提で署名なし）は spec FR-04 の「権威ある readback」に十分か — PoC-D の論点。
- Open のままの Issue（#294/#295/#304/#309/#313/#316/#321/#322/#323/#324/#329/#330/#462/#476/#483）のうち、コードは merge 済みだが Issue が open のものは「残スコープ（Windows lane・real-host matrix 等）」か「close 漏れ」かを個別に判定する必要がある。本突合ではコード存在のみ確認し、Issue 状態の是正は別途行う。
