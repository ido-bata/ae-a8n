# 閉ループ制御への再構成 — 技術選定・実装計画

- 状態: Accepted — #492 の突合・PoC 採否・確定差分記録（[decisions.md](decisions.md)）により昇格。実装は IMPL-1〜5 の独立 Issue で進行
- 達成目標・完了判定: [goal.md](goal.md)
- 実装突合・技術選定ゲート: [#492](https://github.com/ido-bata/ae-a8n/issues/492)
- 要求: [spec.md](spec.md)
- 外部提案（履歴資料・規範ではない）: [Neon 改訂仕様 v2](../../docs/evidence/release-0-7-0-review/neon-revised-design-v2.md)
- #337 / #490 / #436 / #347
- 現行資料: [#488 dossier](../../docs/evidence/release-0-7-0-review/README.md)

## 1. 進め方

[goal.md](goal.md) が実行目標であり、本計画はその達成に向けた初期の技術仮説・採否条件・依存関係を示す。手順消化は完了条件ではない。実行者は証拠に基づく方式選定・計画変更・Issue分解を自律的に行い、変更を正本へ反映する。安全性契約と受入境界は維持する。

方式未確立のまま #436 のattemptを反復しない。過去の失敗・ログ・候補を保全し、まず既存コードと証跡から維持・変更・撤去の差分を特定する。少数の対照実験で技術仮説を判定し、下記の採否条件に従って技術選定を記録する。結果と依存が確定したsliceから実装へ進む。全PoC完了を独立したsliceの不必要な待ち条件としない。包括受入だけは必要な方式・実装・統合が完了してから実施する。

PoC-A〜EはmacOSの対象AE buildでの成立性確定を先行する。WindowsのUIA/Win32、入力、capture、bootstrap、profile管理は同等の契約を別PoCで評価し、対応するIssueと証跡を #492 から追跡する。Windows未検証をAC-07で明示し、macOSの成立をWindowsに一般化しない。Windows要求をscopeから削除しない。Windowsの独立した調査・実験準備は並行できる。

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

#492 の実行者が現行コード・PR・証跡を基準SHAに固定して突合する。上表の各行に file:line、呼出経路、既存契約、証跡、維持/変更/撤去、移行・互換、対応Issueを記録し、既存Issueとの重複を整理する。未確認の実装の存在・欠如を断定しない。特に観測writerと実行writer、既存leaseの権威、通知購読と世代fencing、UNKNOWNの依存scopeを先に突合する。

各sliceの実装着手条件は、関連する現行コード突合、PoCの採否、既存Spec/ADRの差分・受入条件・依存の確定である。#492 はこのゲートの追跡Issueであり、独立sliceを全体のclose待ちにしない。ProposedからAcceptedへの昇格は必要な突合・選定・正本の整合が揃ったときに実行者が明示する。別の第三者レビューを待つことは追加条件としない。

## 2. 技術成立性の対照PoC

各PoCは原則3〜5試行の比較、軽量RTT測定など必要な箇所のみ10回程度から開始する。半日等の時間枠は初期提案とし、各実験前に経過時間、試行数、資源、cleanup期限を固定する。失敗時に成功するまで同じ試行を続けない。結果は成立・不成立・不明に区分し、新しい仮説を立てる条件を記録する。既存の生証跡から判定可能なら再実験を省略する。

| ID / 追跡 | 仮説と最小比較・測定 | Go（構造的成立条件） | No-Go / 不明時のPivot条件 | Pivot先（候補、実証前） |
| --- | --- | --- | --- | --- |
| PoC-A / FR-02/06/07 | AX flapping・撮影暗転。現行helperと固定識別の最小probe、同じGUIセッションのFinder・可視marker・AE通常窓・modalを比較。生AXError、時間、TCC/署名/CDHash、session、census、画素統計、capture API、sample。 | 対照により利用可能な観測軸、障害候補・不明範囲を識別し、既知の正負対照で安全な経路選択が可能。現行helperが安定し予算内なら維持。 | 現行helperだけ失敗する、対照も失敗する、対象窓のみ暗転が継続する、観測の鮮度/期限が守れない場合は当該方式を保留。署名差だけでTCC原因を断定しない。 | 固定識別/署名の最小helper分離・TCC責任主体の診断、GUIセッション再構成、ScreenCaptureKitのwindow/display経路と既存captureの比較、census＋process診断。別経路でも不明ならopaqueとして安全な復旧へ。 |
| PoC-B / FR-01/05 | #487のmap時刻、window出現、初回投入、handler/transport応答を比較。各phase時刻、実送出、modal、timeout、cleanupを計測。危険な対照は認可済み隔離環境のみ。 | 初回投入の前提を独立した証拠で満たせ、bootstrapからtransport readinessまで循環なく到達。3/3の最小対照で副作用・起動阻害なし。 | mapと登録完了の不一致、unknown後の投入で異常、bootstrap自体がmodal/閉塞を誘発、前提が循環する場合はその投入経路を棄却。猶予延長で解決扱いしない。 | 既存in-AE startup script / dispatcher事前activation、認可済みCEP startup hook、native-channelの初期化signal、AE側準備完了ファイル/nonce handshake。導入負担・OS/AE互換・安全性を比較し、既存契約を再利用。 |
| PoC-C-1 / FR-03/06/07 | AXなしの既知modal・文字付きpanel control。対象限定入力、認可済み前面化＋入力、フォーカス確認済みshortcutを比較。対象根拠、DPI、遮蔽、事後oracle、時間、割込み、cleanup。 | 正負対照で対象解決と入力到達・事後照合が成立。最小3/3到達、対象外送出なし、foreign割込み時に譲歩。 | 撮影不能、曖昧な対象、座標/フォーカス不一致、入力拒否、oracleなし、部分入力後に結果不明なら当該経路を棄却。 | 別capture経路、AX/UIAが健全な場合の構造解決、視覚構造アンカー＋入力方式の比較、認可済み環境分離。opaque modalは安全な復旧・離脱。 |
| PoC-C-2 / FR-03/06/07 | 非テキストのTimeline keyframe/indicator、scrub/drag等と実OS IME。テンプレート、相対幾何、レイアウト＋視覚検証、実キー・入力ソース・composition/commit/cancelを比較。 | 代表非テキスト操作のターゲット解決・実入力・事後oracle、実OS IMEの変換/確定・取消・復元が検証可能な範囲で成立。部分入力・foreign割込みの負例を通す。 | 視覚候補が一意でない、dragが届かない、IME入力到達/確定を照合できない、状態復元が保証できない場合は該当能力を保留。 | 既存locator/AX/UIAとの複合、別視覚アンカーや入力vehicle、隔離session、CEP/ScriptUI/native別のfixture。CDP compositionや直接value設定は実OS IMEの代替証明にしない。内部APIは意味操作としてのみ別提供。 |
| PoC-D / FR-01/02/04/05 | script-invocation、dispatcher、native-channelを個別比較。通常RTT、modal中の死活・閉塞分離、解除後の復帰、request IDと結果回収、導入負担。 | 下記D1〜D3の構造的条件を満たす経路を候補として維持し、事前固定した比較予算で性能を評価。 | D1〜D3のいずれかが成立しない、または予算超過の支配的コストを解消できない場合は、その方式の役割・採用範囲を縮小。 | 既存経路のOOB監視/結果台帳/再接続改善、session単位helper、最小CEP Node probeの比較。CEPでも成立しない場合のみ追加AEGP/native bridgeを検討。 |
| PoC-E / FR-02/03/08 | dirty終了→起動循環。認可済み隔離環境で通常終了、異常終了、管理profile復元を比較。共有環境は非破壊観測・認可済み起動終了のみ。profile差分・変更主体・cfprefsd・modal・再発・時間・次作業。 | 再発循環を断つ方式が成立し、対象外データ・認証・設定の保護と再起動後の目的達成を確認。共有環境は独立の継続条件を立証。 | profile復元で再発、cfprefsdによる書き戻し、共有参照や認証領域の混入、dirty復旧が不明なら当該復元方式を棄却。 | 管理profile境界の再特定・正常終了改善、既知modal復旧、専用ユーザー/remote hostの比較。無断の共有Prefs変更や認証状態変更は不可。 |

#### PoC-Dの第一関門（性能目標から独立）

- D1: AEプロセスの生存とメインスレッド閉塞を、独立した観測または期限付きの明確な境界で区別できる。単なる長時間timeoutを死活判定にしない。
- D2: 既知modalの解消後、AE再起動や手動再接続を要求せず次の正規操作が疎通する。自動再接続が必要なら方式・時間・結果を記録する。
- D3: request IDに結合した重複防止・権威ある結果回収・UNKNOWNの非再送を既存構造または具体的な移行で成立させられる。

まずD1〜D3を満たす候補を選別する。性能の比較条件は実験前に §3 の初期目標・打切り候補とbaselineから固定し、途中で閾値を緩めない。最終SLOは方式採否後・包括受入前に確定する。構造的条件を満たしても性能不足なら改善またはPivotする。

#### PoC-C-2のoracleと安全性

非テキストUIは対象の外形、親panel・相対位置、テンプレート、時刻・zoom・scroll・DPI変化を組み合わせ、実操作前後の画像と意味状態readbackを対照する。dragはmouse down/move/upと実際の順序・位置変化を記録し、座標到達だけで成功としない。

IMEは実OS入力ソースの識別・切替、物理/合成キー入力の経路、未確定文字列や候補ウィンドウの観測可能範囲、変換・確定・取消後の実フィールド値、画面、入力ソース・押下状態の復元を記録する。CEPのprotocol composition（Tier 1a）、実OS IME（Tier 1b）、ScriptUI/native/customの実入力と確定値（Tier 2）を別判定する。観測不能なcomposition内部は未証明とし、clipboard/direct valueのみを実OS IMEのPASSとしない。foreign focus割込み時の中断、押下解放、無断再前面化0回、後続独立作業を検証する。

#### PoC-Eの設定境界

AE Prefs、アプリ固有の復旧状態、共有キャッシュ・外部参照、Adobe認証/ライセンス関連ディレクトリを実パス・所有者・参照先で区別する。cfprefsdのキャッシュ・遅延書戻しの有無を起動前・終了後・復元後の観測で確認し、ファイルハッシュだけで隔離や永続性を断定しない。AE自身の通常書き込みとツールの変更を分離する。認証・ライセンス・OS権限の自動変更、共有設定の削除/復元は禁止する。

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
| IMPL-1 | 二つのwriter権威・schema互換、観測鮮度/epoch fencing、操作前提評価、実行中通知、UNKNOWN依存scope、有限の経路選択 | A/Eの該当結果、#492の該当突合、既存安全契約 |
| IMPL-2 | 経路別bootstrap/readiness、初回投入gate、#487の危険経路撤去、deadline | B、IMPL-1の該当契約 |
| IMPL-3 | capture品質、非AX target resolver、入力・結果oracle、Foreign Focus Yield、既存AXとの切替、panel・modal・非テキスト・実OS IMEの縦切り | A/C、IMPL-1の該当契約 |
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

本計画はNeonの条件付き承認の指摘を反映した実行の正本である。#490は設計文書の整備、#492は現行コード突合・技術選定・既存正本との整合を追跡する。#490のcloseは技術選定完了を意味しない。PoC結果と根拠・判断・受入条件をGitの正本に固定し、別の第三者レビュー待ちを追加しない。

既存の採用済みvendored skillsおよび lock を利用し、上流現名称は rebuildup/aude-skills とする。固定済み版・hashを無断更新しない。AGENTS.mdとlockに残る旧名称は別途移行の対象とし、このdocs PRでskill更新しない。

ticketごとの局所・契約検証と、freeze後の包括受入を分ける。release→main・npm公開は別の明示承認を必要とする。#347は承認されていない。#492の突合と技術検証、必要実装・下流統合・固定候補・受入条件の確定なしに#436の反復を再開しない。
