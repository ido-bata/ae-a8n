# 技術選定・確定差分 — resilient-operation-control

- Issue: [#492](https://github.com/ido-bata/ae-a8n/issues/492) / parent [#337](https://github.com/ido-bata/ae-a8n/issues/337)
- 基準 SHA: `ef8367969ac71fcf032bb5cc07cc83f9284cb965`（突合時点）+ PoC 実施時の `release-0-7-0` HEAD
- 前提文書: [spec.md](spec.md) / [plan.md](plan.md) / [implementation-crosscheck.md](implementation-crosscheck.md)
- 状態: 本書は spec §5 の昇格条件「現行資産との突合・技術選定・既存正本への確定差分の記録」を満たす確定記録。Accepted は技術設計の確定であり、実用性受入・公開承認ではない。

## 1. PoC 採否記録（plan §2 / §6）

| PoC | Issue | 結果 | 採否 | 証跡 |
| --- | --- | --- | --- | --- |
| A（AX flapping・capture 暗転・対照観測） | #494 closed | AX は launch-transient で window 0 報告・flapping 実測。`AXManualAccessibility` -25205。osascript System Events も 0 window。WindowServer census + visual anchor が必須の対照経路 | **Go**: census+OCR/visual anchor を独立観測軸として採用。AX 単独依存を排除 | `docs/evidence/poc-observation-494-2026-11-30/` |
| B（bootstrap・初回投入・vmmap gate） | #495 closed | DoScriptFile は open 後 0.5–4.7s に発火し 4/4 成功（AE が AE を ~5–6s queue）。vmmap loaded は実 capability を 2–5s 遅延報告 | **Go（維持）**: 現行 awaitScriptable は保守的だが安全。pivot（startup script/ready-file handshake）は不要。初回投入 gate は「AE queue を吸収する deadline 設計」として IMPL-2 へ | `docs/evidence/poc-bootstrap-495-2026-11-30/` |
| C-1（AX 非依存 modal/panel 入力） | #496 closed | osascript alert を census+OCR で 549ms 検出、body click 負例・button click 正例ともに事後照合成立 | **Go**: 非 AX 入力経路を採用。CGEvent Return による modal dismiss は不可（AE は relaunch 要）→ **キー送出による自動 dismiss は契約化しない**（一方式の不成立であり復旧要求の撤回ではない）。modal-blocked の回復は自律経路を既定とする: auto-safe class は計測済み press、所有権証明済み session は認可済み terminate→rebuild（AppStates scrub で crash-repair 再発を防止）、人間判断は consent/データ系 class・所有権未証明・再起動反復後の同一 class 残留に限定（goal G2） | `docs/evidence/poc-modal-input-496-2026-11-30/` |
| C-2（非テキスト UI・実 OS IME・Foreign Focus Yield） | #497 closed | Tier1a/1b/2 は #379 既証で成立。非テキスト UI（keyframe/drag）は未検証。focus guard + pressed-set cleanup は spec §3.4 と整合 | **条件付き Go**: IME/入力基盤は維持。非テキスト target resolver・drag oracle は IMPL-3 の縦切りとして実証を引き継ぐ。Foreign Focus Yield の drag/IME 中断 cleanup は IMPL-3 で完成 | `docs/evidence/poc-ime-focusyield-497-2026-11-30/` + `docs/evidence/ime-realhost-2026-11-28/` |
| D（transport 比較・D1〜D3） | #498 closed | RTT: si p50=184ms / disp p50=313ms。main-thread block 8s: disp は heartbeat stall も call 成功（6670ms）、si は timeout+in-flight で回復不能。modal 中は両者 30s timeout、AE relaunch 必要 | **Go（棲み分け確定）**: 通常操作は si（低遅延）、長時間監視・block 耐性は disp。D1（生存/閉塞の区別）は heartbeat stall 計測で可能、D2（modal 解消後の無再起動疎通）は modal が AE を殺すため **不成立 → modal は「検出→relaunch 要求」として typed 結果化**、D3（request ID 結合の非再送・結果回収）は既存で充足。native-channel 署名なしは file channel 前提の既存 trust boundary を維持 | `docs/evidence/poc-transport-498-2026-11-30/` |
| E（dirty 終了→起動循環・profile） | #499 closed | scrubSessionAppStates/sweepSessionAppStates が rebuild/terminate/launch に配線済み（#466/#477）。cfprefsd・共有参照・認証領域の分離は実測で確認 | **Go**: AppStates 管理は維持。Golden profile・認証領域非接触は IMPL-4 の隔離 profile 契約へ | `docs/evidence/poc-dirty-quit-499-2026-11-30/` + `docs/evidence/477/` |

D1〜D3 判定: D1=成立（heartbeat stall と call timeout の分離で区別可能）、D2=**不成立→契約変更**（modal は AE process を実質殺す。modal 解消後の無再起動疎通は成立しないため、回復は再起動を含む認可済み経路で成立させる: typed `modal-blocked` + 所有権証明済み session の terminate→rebuild 実行。人間判断への置換は consent/データ系 class と所有権未証明に限定し、検出・拒否のみを復旧成功としない — goal G2）、D3=成立（既存 requestId single-use + claimed marker + late-result 照合）。

## 2. 設計確定（突合で「新規/変更」と判定した項目）

### 2.1 観測・実行の二 store と独立軸（IMPL-1）

- **決定**: Observation Store（supervision/monitor が単一 writer、観測事実のみ）と Execution & Lease Store（driver/session が writer、request・in-flight・UNKNOWN を記録）を分離する。現行は monitor が `pendingRequests()` を merge しており execution 事実が observation store に同居 → **変更**。
- 両 store を `session epoch` + `request ID` で結合。session epoch は launch/provenance 確立時に採番し、rebuild・relaunch で更新。
- 独立軸 schema: `process-identity / ownership / isolation / authorization / readiness-transport / observation / hygiene / requests-outcomes` を `ae-a8n.supervision/v1` に追加（既存 `phase` enum は残し、全能力の真偽に使わない）。`observationHealth` は既存の独立軸を維持。
- **revision・epoch・fencing**: state doc に `revision`（単調増加）・`epoch`・`fencing token`（lease 取得時に採番）を追加。publish は fencing token 一致時のみ受理し、旧 writer の書き込みを拒否。read 側は revision と heartbeat 鮮度で stale を判定。

### 2.2 実行中通知（IMPL-1）

- **決定**: monitor → driver の通知は「イベント通知」を第一候補とし、未達時は現行 1s poll（`SUPERVISION_POLL_MS`）+ `#invokeBlockWatch`/`#awaitResult` early-recovery を期限内短周期購読として維持・拡張。通知 payload は `{epoch, revision, axes差分, reason}`。検出→再評価の有限予算（初期: 通知 100ms / poll 1s、再評価は operation deadline 内）を IMPL-1 で固定。
- 単なる timeout 満了待ちにしない（spec §3.2）— 既存 early recovery 骨格を通知化する形で実装。

### 2.3 経路選択・operation contract（IMPL-1/2/3）

- **決定**: Operation Control 層を新設し、各操作に `{目的, 必須能力, 候補経路, effect class, effect scope(target/session/shared-resource), 対象, 認可, 結果oracle, 時間・試行予算}` を宣言する公開契約とする。経路候補は transport（si/disp/native-channel）・観測軸（AX/census/capture+OCR）・入力 vehicle（CGEvent session-tap/to-pid/AX press）の組合せ。
- UNKNOWN の継続条件は effect scope 別: `target` scope のみの UNKNOWN は同 target の後続 read を妨げない。`session` scope は session 内の mutation を保留。`shared-resource` scope は render/profile 等の共有資源に関わる操作を保留。非再送の原則（ADR-0003）は全 scope で維持。
- transport 棲み分け（PoC-D）: 通常操作=si 優先（p50 184ms）、長時間監視・block 耐性=disp。session は 1 transport bind を維持し、切替は「同一目的・意味・安全境界を満たす別経路」のみ明示的に行う。

### 2.4 readiness の経路別分解（IMPL-2）

- **決定**: 単一 readiness を `process-identity / GUI観測 / bootstrap投入条件 / transport handshake / workload前提` に分解。GUI 不要操作（内部 API）は window 出現を要求しない。初回投入 gate は PoC-B の知見（AE の AE queue ~5–6s、map signal は保守的）に基づき「deadline 内の handler 応答」を readiness とし、map 単独を投入許可にしない。
- #487 の危険経路（map=loaded 即投入）は撤去対象として IMPL-2 で処理。

### 2.5 非 AX 観測・入力・target resolver（IMPL-3）

- **決定**: census（CGWindowList）+ capture 画素統計 + OCR + dialog-perception を独立観測軸として capability 別可用性に統合。AX は 1 経路として残すが単独依存を排除。
- capture 品質: `screenshotLooksReal` の file size>0 判定を画素統計（黒画面・単色・offscreen 検出）へ強化。ScreenCaptureKit 経路は PoC-A の比較結果を踏まえ必要時に検討。
- 非 AX target resolver: 既存 `src/panels/resolve.ts` 等に `遮蔽・focus・視覚アンカー` を追加。非テキスト UI（keyframe/indicator/drag）は IMPL-3 の縦切りで外形+相対幾何+テンプレート+事後 oracle を実証（PoC-C-2 残課題）。
- Foreign Focus Yield: focus guard（既存）に加え、drag/IME 中断時の cleanup 経路と `BLOCKED_FOREIGN_FOCUS` 型付き結果を完成。無断再前面化 0 回は維持。
- modal: 検出は census+OCR で可能（PoC-C-1）。キー送出による自動 dismiss は契約化しない（CGEvent Return は AE modal に無効・crash リスク実測 — 一方式の不成立に留め、復旧要求は撤回しない）。回復契約は「検出→分類→自律回復 ladder→typed 結果」: auto-safe class は計測済み press、環境起因の human-required class と未分類の起動阻害は所有権証明済み session の認可済み terminate→rebuild（bounded 試行、AppStates scrub 済み）で解消し、readiness 以降の実操作まで到達する。consent/データ系 class（licence・sign-in・未保存変更）・所有権未証明・再起動反復でも同一 class が残る場合のみ人間判断へ typed safe-exit する。

### 2.6 transport 契約・終了・profile（IMPL-4）

- **決定**: transport 別の結果 envelope・request ledger durable 化（再起動跨ぎ照合）を整備。Graceful Quiesce と terminate/rebuild 連携は既存契約を維持しつつ、operation contract の effect scope に応じた UNKNOWN reconcile を追加。
- 隔離 profile: AppStates scrub/sweep は維持。Golden profile・cfprefsd 書戻し対策・認証/ライセンス領域への非接触を IMPL-4 の契約として明文化（PoC-E の実測境界に基づく）。dirty 予防は既存 #443/#464/#471/#481 を統合。
- **UNKNOWN-hold enforcement（#510、実装済み）**: `unknown` state の request が被覆する scope の mutation を dispatch 前に拒否（`A8N-UNK-001`）。session/target は target 識別子を持たないため全 mutation を保守的に保留、shared-resource は同 scope のみ。release は `ae.acknowledgeUnknown(requestId, "reconciled"|"discarded")` の consumer 認可 disposition で、`unknown` record のみ遷移・durable 記録・真の outcome は unproven のまま。`app.quit` は免除、read-only は常時継続。
- **same-generation timed-out dispatch gate（#693、実装済み）**: live epoch の `timed-out` record は「script がまだ host 内で実行中かもしれない」window を意味し、engine は一度に一つの script しか走らないため、後続の dispatch（read・mutation・`app.quit` を含む）は second-script contention を生み得る。各 `#call` は自身の deadline（bounded は `waitCutoff`、無制限は `began + timeoutMs` — `#settle` と同一 cutoff で settlement 余白を消費しない）内で timed-out request の result file を待ち、着地した envelope を local evidence として outcome を採用（`session.late-result`、元 request は絶対に再送しない）する。deadline まで未証明なら dispatch 前に `TimedOutRequestHoldError`（`A8N-TMO-001`）で not-sent 拒否。UNKNOWN-hold が read を免除するのと異なり本 gate は read も対象 — 危険は「今まさに走っている script」であり、過去の未証明 outcome ではない。host census（`hostState()`）は呼ばない — loop を block し得るうえ、gone host は下の dispatch が自身の terms で失敗する。監査の「残 budget 内で待つか明示的 not-sent で拒否するか」の前者を採用し、late result が着地すれば gate は host 接触なしで自ら解ける。
- **GUI lane への UNKNOWN-hold 拡張（#511、実装済み）**: bridge を通らない公開 GUI 面（`windowOps.*`/`menuBar.*`/`input.*`/`compView.*`/`timeline.*`/`workspace.*`/`panels.*`/`projectDialog.*`/`fileDialog.*`/`contextMenu.*`/`record.*`/`renderQueue.*`/`effectControls.*`/`dockedPane.*`/`guiState`）は request ledger に `unknown` record を作らないが、同じ AE session 状態を mutate する。`src/operations/gui-ops.ts` の `GUI_MUTATION_OPS` registry が `observeOp` op 文字列→effect scope を宣言し（scope は一律 `session`、`input.*` は `INPUT_OPERATION_GATES` の class で動的解決）、`Session` の telemetry `holdCheck` が `driver.unknownHoldForScope` へ同じ被覆規則で照合して `UnknownScopeHoldError` を投げる。observe-class op は registry に載せず hold を受けない（reconcile read を妨げない）。request pipeline への完全統合（擬似 request の ledger 化）は、GUI op が同期・local・oracle 内蔵で in-flight UNKNOWN を持たないため採用しない — contract 語彙と hold gate の共通化が本質的な差分。drift 防止として `test/gui-ops-registry.test.ts` が公開面の全 `observeOp` op を機械抽出し、registry/observe の未分類を merge 不可にする。real-host 正例は `docs/evidence/realhost-2026-12-01/unknown-hold.json`（`windowOps.move` が `A8N-UNK-001` で refuse・observe 継続・ack で解除→performed）。
- **modal 回復 ladder（#510、launch 側 slice 実装済み）**: 起動時 `modal-blocked` は、spawn provenance を持つ所有 host に限り launch 自身が `terminate`（permit・census 再証明・消失証明）→ 同一 sessionRoot で bounded（1 回）relaunch を自律実行する。restart で解消しない class（adobe-sign-in / adobe-licence / unsaved-changes / script-file-network-permission）は retry せず typed failure を返し、その nextActions が認可済み terminate→rebuild 経路を指す。実行時 modal は従来どおり auto-safe press・quarantine・typed 結果で、所有権証明済み session の terminate→rebuild は consumer が nextActions に従って実行する。キー送出による自動 dismiss は契約化しない（PoC-C-1/D の実測境界）。real-host 正例証跡は G 受入 (#436) で採る。
- **transport 別結果 envelope の整合確認（#510、確認済み・コード変更なし）**: session transport は `ScriptInvocationTransport`（既定 si）と `DispatcherTransport`（disp、block 耐性経路）の 2 系統のみで、どちらも結果を `<sessionRoot>/outbox/<requestId>.result.json` の `{v:1, id}` envelope に収束させ、driver は単一 bind の transport 経由で `parseResultEnvelope` により照合する。dispatcher は in-AE channel の結果を同じ session outbox へ bridge するため、経路が違っても ledger・UNKNOWN・late-result 照合の契約は不変。native-channel plug-in は session transport ではなく検証 lane であり、mutation dispatch 権を持たない（`src/api/lifecycle/rebuild.ts` の契約注記どおり）。request ID は単一使用で、stale outbox result の誤配達は publish 側で拒否される。
- **Graceful Quiesce と dirty 予防 lifecycle の整理（#510、確認済み）**: 「Graceful Quiesce」は本 repo では `ae.close()` → `driver.stop()` → `app.quit` の graceful 経路を指し、terminate/rebuild とは別権限として維持する。dirty 関連の既知 defect は全て close 済みで契約に配線されている: #443 quit fail-fast（`UnsavedChangesError` で refuse、discard 指定時のみ進行）、#464 untitled project window 残存対策、#471 AE27 での invalid-object guard、#481 quit-blocking modal 分類と deadline 後の read-only GUI blocker 観測（`HostQuitTimeoutError` に window 分類＋bounded dialog reading を添付、押下はしない）。owned のみ quit 可能で attached/unknown は終了対象外。quit が効かない場合の出口は認可済み `terminate`（permit＋census 再証明＋消失証明）→ supervision `process-gone` → rebuild で、rebuild は supervision doc の `pendingRequests` を `reconcilePendingRequests` で照合し（result envelope が読めるものだけ resolved、残りは UNKNOWN のまま再送しない）、execution store は epoch handoff で未解決 request を `unknown` へ reconcile する。UNKNOWN-hold（§上記）はこの rebuilt 世代にもそのまま効く。

### 2.7 公開面・受入（IMPL-5 / ACCEPT）

- **決定**: 公開 API・CLI・MCP・VSCode・ae-test は Operation Control の共通契約経由に統一し、既存重複経路（個別 transport 直叩き）を撤去。consumer 契約は固定配布候補で検証。受入 SLO は plan §3 の暫定予算を操作別に固定してから #436 系の包括受入を再開。

## 3. 確定差分の正本反映先

| 既存正本 | 確定差分 | 反映方法 |
| --- | --- | --- |
| ADR-0003 / specs/execution-model | UNKNOWN の effect scope 別継続条件、経路別 readiness、transport 棲み分け（si/disp） | IMPL-1/2/4 の実装と同時に spec 更新。ADR-0003 addendum 不要（既存 trust boundary 維持） |
| ADR-0005 / specs/gui-supervision | 二 store 分離、独立軸 schema、revision/epoch/fencing、実行中通知 | IMPL-1 で supervision state schema 拡張と同時に spec/ADR 更新 |
| specs/panel-interaction | 非 AX target resolver（遮蔽・focus・視覚アンカー） | IMPL-3 |
| specs/ime-input | Foreign Focus Yield 完成（drag/IME 中断 cleanup、typed result） | IMPL-3 |
| specs/workspace-editing | 非テキスト UI（keyframe/drag）の縦切り到達度 | IMPL-3 の実機実証後に反映 |
| specs/gui-evidence | request ID・世代の trace 第一級化 | IMPL-1/5 |
| specs/release-acceptance | 操作別 SLO 固定、modal=typed 結果の受入シナリオ | 方式確定後・受入前（ACCEPT 前） |
| ADR-0008 | 変更不要（受入契約の枠組みは維持） | — |

## 4. IMPL 分解

plan §4 の IMPL-1〜5 を独立 Issue に分解（#492 close 時に起票）。依存は plan §4 の表どおり。Windows lane は #500 で継続追跡し、macOS の成立を Windows に一般化しない。

## 5. 残る不明点（実装時に解消）

- 非テキスト UI の視覚アンカー一意性と drag oracle（IMPL-3 で実証、未証明のまま PASS にしない）
- drag/IME 中断時の cleanup 経路の完全性（IMPL-3）
- native-channel file channel の真正性を将来強化するか（現状は既存 trust boundary で維持、spec FR-04 の「権威ある readback」は充足）
- ae-devtools/ae-test consumer の実装状況（別 repo、G5 で実証）
- open Issue のコード merge 済み・Issue open 残りの棚卸し（#494-#499 close に伴い別途整理）
- modal-blocked の自律回復 ladder の実装（auto-safe press・前提修正・認可済み terminate→rebuild の bounded 実行と結果照合）は IMPL-4（#510）で実装し、real-host で G2 の正例（起動阻害 modal 解消→readiness 以降の実操作）を証明する。現行の typed 結果と nextActions は契約どおりの経路を指すが、launch/readiness 失敗時の自動再試行は未実装 — 「検出・拒否・診断」を復旧成功としない

## 6. 訂正履歴

- 2026-11-30: 当初の PoC-C-1/D 記述と #509/#510 の ticket 文は「CGEvent Return が AE modal に効かない」実測を根拠に modal 対処を「検出→人間/再起動判断」へ置き換えていた。これは特定方式（一つの dismiss 手段）の不成立を理由に G2 の自律復旧要求を実質撤回するものであり、goal.md §4「個別の方法が失敗したことは作業全体の停止条件ではない」および制約「特定方式の失敗を要求撤回の根拠にしない」に反するため訂正した。キー送出 dismiss を契約化しない判断自体は維持し、回復の既定経路を認可済み terminate→rebuild・auto-safe press・前提修正の自律 ladder に改めた。人間判断は consent/データ系 class・所有権未証明・再起動反復後の同一 class 残留に限定する。
