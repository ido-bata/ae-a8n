# 閉ループ制御への再構成 — 技術選定・実装計画

- 状態: Proposed
- 要求: [spec.md](spec.md)
- 外部提案: [Neon 改訂仕様 v2](../../docs/evidence/release-0-7-0-review/neon-revised-design-v2.md)
- #337 / #490 / #436 / #347
- 現行資料: [#488 dossier](../../docs/evidence/release-0-7-0-review/README.md)

## 1. 進め方

方式未確立のまま #436 のattemptを反復しない。過去の失敗・ログ・候補を保全し、まず既存コードと証跡から維持・変更・撤去の差分を特定する。少数の対照実験で技術仮説を判定し、独立レビューで設計・採否条件を評価する。結果と依存が確定したsliceから実装へ進む。全PoC完了を独立したsliceの不必要な待ち条件としない。包括受入だけは必要な方式・実装・統合が完了してから実施する。

### 現行資産の突合対象

| 既存正本・資産 | 調査する差分 |
| --- | --- |
| ADR-0005、specs/gui-supervision、src/supervision/monitor.ts、detached.ts、lease/state、#295/#450 | 観測専用monitor、単一writer、heartbeat、状態の鮮度・schema、実行側の参照・通知・復旧起点、既存phaseと独立軸の関係 |
| ADR-0003、specs/execution-model、driver/driver.ts、script-invocation.ts、#487 | 起動・bootstrap・ready判定、vmmap tri-state、初回投入、phase deadline、transport別の前提 |
| #321/#451/#462、driver/gui-recovery.ts、window-census、dialog-taxonomy、native helper、evidence | census・AX・capture・OCRの呼出元と独立性、失敗時の生エラー、黒画像・offscreen、対象解決と入力 |
| #458、launch-provenance、api/terminate.ts、api/rebuild.ts、#466/#477 | 起動前帰属、消失証明、退出認可、再発循環、app-state-registry、共有/隔離の変更範囲 |
| script-invocation、dispatcher、native-channel、host/a8n-host.js | request ID、effect class、結果の真正性、再送制御、bootstrap、再接続、既存public APIとの互換性 |
| #343〜#346、panel/input/workspace/evidence specs、下流関連Issue | 非AX基盤の再利用、実GUI操作と内部APIの区別、GUI・render証跡、下流契約 |
| #431〜#436、ADR-0008、release-acceptance | ledger、タイミング、teardown、性能予算、保証境界、固定候補、受入シナリオと結果分類 |

既存実装の調査は別エージェントが行う。現行コード・PR・証跡で採否の根拠を確定し、既存Issueとの重複を整理する。上表は突合指定であり、未確認の実装の存在・欠如を断定しない。

## 2. 技術成立性の対照PoC

各PoCは原則3〜5試行の比較、軽量RTT測定など必要な箇所のみ10回程度から開始する。半日等の時間枠は初期提案とし、各実験前に経過時間、試行数、資源、cleanup期限を固定する。失敗時に成功するまで同じ試行を続けない。結果は成立・不成立・不明に区分し、新しい仮説を立てる条件を記録する。既存の生証跡から判定可能なら再実験を省略する。

| ID / 追跡 | 仮説と最小比較 | 測定・採否条件 |
| --- | --- | --- |
| PoC-A / FR-02/06/07 | AX flapping・撮影暗転の原因層分離。現行helperと固定識別の最小probeを同一GUIセッションで比較。Finder、自前可視marker、AE通常窓、AE modalを対照。 | 生AXError、取得ms、TCC trust、署名/CDHash、session、census、画素統計、capture API、sample。OS/セッション/helper/AEプロセス/AE UIの原因候補を区別。複合・不明も記録し、使える経路を特定。3回の分類を一般化しない。 |
| PoC-B / FR-01/05 | #487のmap時刻、window出現、初回投入、handler/transport応答を比較。bootstrap自体の安全性を確かめる。 | 各phase時刻、実送出、modal発生、readiness結果、timeout、cleanup。安全に初回投入可能な条件・別bootstrap経路を判定。既存実験を活用し、異常を起こす比較は隔離・認可済み環境に限定。 |
| PoC-C / FR-03/06/07 | AXなしの実GUI操作。既知modal、代表panel control、Timeline等の縦切りを対象に、対象限定入力、認可済み前面化＋入力、ショートカットを比較。 | 対象根拠、DPI、window帰属・遮蔽、入力到達、事後oracle、操作時間、focus/foreign割込み、cleanup。3/3の到達と負例は技術成立の根拠のみ。失敗は原因・適用範囲を記録し代替方式を検討。 |
| PoC-D / FR-01/02/04/05 | 既存script-invocation、dispatcher、native-channelの正常時RTT、modal中の応答と死活分離、解消後復帰を比較。必要時にCEP Node最小probeを追加。 | RTT分布、初期導入、process/transport状態、結果回収、復帰、認可、OS差。既存方式が予算と機能を満たせば再利用。CEP/AEGPは比較で必要性が示された場合のみ候補。 |
| PoC-E / FR-02/03/08 | dirty終了→起動の循環。管理された隔離環境で通常終了、異常終了、許可されたprofile復元を比較。共有環境は非破壊・認可済みの起動終了と観測に限定。 | profile差分、変更主体、起動/終了時間、modal、再発、元データ・対象外領域、次作業。AE自身の通常Prefs変更を無断書換えと区別。隔離profileの範囲を立証し、共有設定を強制復元しない。 |

### 技術選定の記録

PoCごとに候補方式、現行baseline、仮説、手順、正負対照、環境・対象・認可、予算、全結果、残る不明点、採否理由、関連US/FR/ACを記載する。実機laneと共通資源は調停し、独立した実験準備は並行化する。対照実験の少数サンプルは信頼性や安定したp95を保証しない。

## 3. 性能・有限性

以下は Neon 案の測定目標・打切り候補であり、確定SLOではない。現行baselineとPoCから実行環境別・操作class別の予算を決め、受入前に固定する。重いrenderやAE自体の正当な処理は軽量操作と分ける。

| 工程 | 初期目標 p95 | 打切り候補 |
| --- | ---: | ---: |
| 軽量状態観測 | 50ms | 150ms |
| 単発AX | 100ms | 300ms |
| 内部Ping | 150ms | 500ms |
| 軽量内部操作 | 300ms | 操作別 |
| capture品質判定＋OCR | 400ms | 1.2s |
| 既知modalの検出〜解消 | 2s | 5s |
| 通常終了 | 3s | 8s |
| 隔離環境での復元・再起動 | baseline＋2s | 45s |
| 安全離脱の診断返却 | 1s | 3s（cleanup全体とは区別） |

timeout延長で成立扱いしない。期限は全工程の親予算と整合させ、予算超過だけで強制終了権限を得ない。helper起動、IPC、観測、撮影、OCR、AE処理、ポーリング、判断、復旧、終了、残留確認を分離計測する。セッション内常駐helperと既存方式を比較し、OSレベル常駐daemonは必要性を実測できた場合に限り検討する。ストレージ・CPU・メモリ・試行数も予算対象とする。

## 4. 実装単位と依存

以下は作業分類であり、各行を巨大な実装ticketにしない。採用方式に基づいて既存Issueを更新するか、Spec Kitのspec/plan/tasksと個別FR/ACを備えた独立ticketに分解する。

| ID | 分割する実装責務 | 依存 |
| --- | --- | --- |
| IMPL-1 | 状態契約・schema互換、観測鮮度/epoch、操作前提評価、実行中通知、有限の経路選択 | A/Eの該当結果、既存安全契約 |
| IMPL-2 | 経路別bootstrap/readiness、初回投入gate、#487の危険経路撤去、deadline | B、IMPL-1の該当契約 |
| IMPL-3 | capture品質、非AX target resolver、入力・結果oracle、既存AXとの切替、panel・modalからPlan B各縦切り | A/C、IMPL-1の該当契約 |
| IMPL-4 | transport契約・結果照合、Graceful Quiesce、terminate/rebuild連携、隔離profile、dirty予防 | D/E、IMPL-1/2の該当契約 |
| IMPL-5 | 公開API・CLI・MCP・VSCode・ae-testへの共通制御接続、既存重複経路の撤去、consumer契約 | 各sliceの公開契約確定 |
| ACCEPT | 固定候補での包括実機受入、consumer・実エージェント評価 | 必要実装・下流統合、確定したSpec/ADR・SLO |

既存ADR-0003/0005、execution-model/gui-supervision、panel-interaction/ime-input/workspace-editing/gui-evidence、release-acceptanceの正本へ確定差分を反映する。新旧正本の矛盾を残さない。必要に応じて互換adapterの削除時期と最小依存版を確定する。ae-devtoolsとae-testは通常公開経路を利用し、a8nの復旧・監視を再実装しない。下流検証には固定packaged candidateを利用できる経路を検討し、公開を未承認のまま前提としない。正式な依存更新は各repoの規定に従う。

## 5. 最終受入と証跡

#436の固定SHA・tarball・全試行ledger・teardown契約を維持する。試験開始前に評価対象、成功oracle、サンプル数、時間・資源上限、各シナリオの目的達成条件と許容結果を固定する。各操作について次を記録する。

- 実行ID、request ID、世代、候補SHA、環境、開始・終了時刻、各工程の予算・時間。
- 初期状態・権限・対象特定根拠、利用経路、送出とreadback、期待結果と実結果。
- 異常の検出・分類・選択したfallback・復旧・照合・後続継続、最終cleanupと残留状態。
- 成功、代替成功、復旧後成功、安全離脱（元目的未達）、人間介入、UNKNOWN、blocked、未実行の別。

報告には目的達成率、異常時の自律復旧成功率、代替経路成功率、独立作業継続率、人間介入率、時間分布、観測された安全性違反と対象範囲を分けて示す。拒否や安全離脱を本来の正常操作のPASSと合算しない。安全性負例では期待された拒否が個別契約のPASSになり得るが、目的達成率とは別に数える。

正常・起動異常・モーダル・AX/UIA不全・撮影不全・通信途絶・結果不明・dirty再起動・foreign割込み・権限不足・実GUI操作・録画・下流連携を含む。観測経路の意図的な無効化と実環境の障害は区別する。#337の3条件エージェント評価、Plan B各要求、macOS/Windows・実行モード別の保証境界を消さない。

## 6. レビュー・delivery境界

この文書はレビュー用の設計仕様・計画である。Neon等の独立レビュアーが仕様、技術仮説、採否条件、実装差分を評価し、著者の記述をレビュー済みとは扱わない。根拠・判断・受入条件をGitの正本に固定する。

既存の採用済みvendored skillsおよび lock を利用し、上流現名称は rebuildup/aude-skills とする。固定済み版・hashを無断更新しない。AGENTS.mdとlockに残る旧名称は別途移行の対象とし、このdocs PRでskill更新しない。

ticketごとの局所・契約検証と、freeze後の包括受入を分ける。release→main・npm公開は別の明示承認を必要とする。#347は承認されていない。独立レビューと技術検証の結果に基づく計画更新なしに#436の反復を再開しない。
