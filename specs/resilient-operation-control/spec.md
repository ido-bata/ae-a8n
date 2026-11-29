# AE自律操作ランタイムの再構成仕様

- 状態: Proposed — 独立技術レビュー・PoCによる技術選定前
- Program: [#337](https://github.com/ido-bata/ae-a8n/issues/337)
- 設計整備: [#490](https://github.com/ido-bata/ae-a8n/issues/490)
- 技術選定・実装計画: [plan.md](plan.md)
- 外部設計レビュー: [Neon 改訂仕様 v2](../../docs/evidence/release-0-7-0-review/neon-revised-design-v2.md)
- 現行実装と受入証跡: [独立レビュー dossier](../../docs/evidence/release-0-7-0-review/README.md)

## 1. 目的と問題

AEをエージェントが開発・検証で実用的な速度で操作し、突発的な異常が発生しても、利用可能な経路を選択して目的達成、復旧、安全離脱、独立した後続作業の継続を行えるようにする。

#337 の US-A1〜A5（自律実行・復旧・安全性・標準経路・テスト継続）と US-B1〜B4（パネル、実入力・IME、AE固有GUI操作、撮影・録画）は維持する。機能の実装、個別PoCの成功、通常経路での実用性は別の達成事項である。

現行の受入記録では起動時modal、AX観測不能・flapping、暗転画像、通信途絶、終了異常の反復が報告されている。観測不能を環境原因と決めつけ、回復待ちを繰り返すだけでは要求を満たさない。個別原因は dossier および生証跡から検証する。観測・実行・復旧の接続不足は設計仮説であり、現行コードの全呼出経路を調べた結論ではない。

## 2. 設計原則・不変条件

| ID | 要求 | 追跡元 |
| --- | --- | --- |
| FR-01 | 通常公開経路が、操作の前提、期限、異常対応、結果照合を共通契約として利用する。専用復旧コマンドの選択やSkill読解に依存しない。 | US-A1/A4 |
| FR-02 | 観測・通信経路の一部の劣化は、その能力に依存する操作に限定して影響させる。継続、代替経路、認可済み復旧、安全離脱を有限予算内で選択する。 | US-A1/A5 |
| FR-03 | 所有権、GUI隔離、プロジェクト隔離、設定隔離、操作認可は独立。対象外AE・データ・環境を操作しない。OS/Adobeの同意・認証・ライセンスを自動承認しない。 | US-A2/A3 |
| FR-04 | 実行結果不明の副作用操作は再送しない。既存の結果envelopeと権威あるreadbackでのみ照合。古いUNKNOWNを保持し、新しい世代の操作と区別する。 | US-A2/A5 |
| FR-05 | Readinessを操作・経路別の検証可能な前提として定義し、bootstrapに循環依存を持ち込まない。 | US-A1 |
| FR-06 | AX/UIAに依存しない観測・入力経路を、ダイアログだけでなく実GUI操作にも利用できる共通基盤として整備する。実GUIを内部状態の直接変更で代替しない。 | US-B1/B2/B3 |
| FR-07 | 異常時を含む観測・判断・実行・終了の証跡を、操作ID・世代・時刻・期限と対応付ける。元画像/録画/renderと加工物を区別する。 | US-A4/B4 |
| FR-08 | 共有環境でも許可された操作を継続できること。隔離を要する復元・破壊的操作には明示された権限と証明が必要。 | US-A3/A5 |
| FR-09 | 性能、再現性、目的達成、安全性、異常後の継続を別々に評価し、固定候補で包括受入を実施する。 | 全US |

既存 [ADR-0003](../../docs/adr/0003-ae-execution-modes.md)、[ADR-0005](../../docs/adr/0005-session-supervision.md)、[安全性ゲート](../../docs/gui-supervision-safety-gates.md) の契約を暗黙に緩和しない。terminateとrebuildは別の操作であり、rebuildは消失を証明した後のみ許可する。monitor leaseは観測の単一writerを保証するもので、mutation権限を付与しない。

## 3. 提案アーキテクチャ

既存のdriver、supervision、transport、platform helper、recovery、evidenceを基礎とし、新たなdaemonやCEPランタイムを前提としない。以下は論理責務であり、新規プロセス・パッケージ・APIを必ず作る指示ではない。

```mermaid
flowchart TD
  A[Agent / ae-devtools / ae-test] --> B[Existing public operation entrypoints]
  B --> C[Operation control: prerequisites / deadline / reconcile]
  C --> S[Supervision and session state]
  C --> R[Execution and recovery routing]
  S --> O[Independent observation channels]
  R --> T[AE transports / scoped native input]
  O --> H[AE and OS]
  T --> H
  C --> E[Trace / evidence / terminal outcome]
```

### 3.1 状態と権限

状態正本は単一writer・lease・永続状態を基礎とする。既存のsupervision phaseはライフサイクルの投影として維持できる。単一enumを全能力の真偽に利用しない。

| 独立した情報 | 必要な内容 |
| --- | --- |
| Process identity | PID、開始時刻、install、ユーザー、GUI session、世代、消失証明 |
| Ownership | owned / attached / unknown と証明の範囲 |
| Isolation | GUI、project、profile、remote/local/isolated-userを個別に表現 |
| Authorization | 操作class、対象、scope、有効期限、mutation lease、入力・終了・設定復元の個別認可 |
| Readiness / transport | 各経路の前提、bootstrap、応答、capability、観測時刻 |
| Observation | census、AX/UIA、capture、OCR、process診断を独立した可用性・品質・鮮度・原因候補として保持 |
| Hygiene | dirty shutdown、既知初期状態、profile drift、復元可否 |
| Requests / outcomes | request ID、effect class、投入状況、結果、照合、UNKNOWN、旧世代 |

不明・矛盾・複合障害を表現する。状態更新の出典、鮮度、期限、世代を保持する。単調なepochの生成・fencing、既存provenanceとの関係、互換schemaの具体形は現行実装突合後に決定する。共有状態の参照のみでは投入時の安全性を保証できないため、操作の直前に必要な対象・認可・観測を再確認する。

### 3.2 操作制御

各操作について目的、必須能力、候補経路、effect class、対象、認可、結果oracle、時間・試行予算を定義する。任意スクリプトを安易にread-onlyまたはidempotentと宣言しない。既存のrequest ID/envelope/dispatch serializationを再利用する。

制御の順序は以下とする。

1. 操作前に前提を評価し、健全な経路で実行する。
2. 必要な能力が劣化している場合、同じ目的・意味・安全境界を満たす別経路へ切り替える。GUI入力の検証をAE内部APIで置換しない。
3. 異常発生時には残り期限内で観測・分類し、認可済みの復旧経路を選択する。実行中の待機は監視と連携し、単なるtimeout満了待ちにしない。進捗中の正当な処理を異常と誤認しない。
4. 結果不明の副作用は照合が成立するまで再送しない。再実行の可否と別の独立操作の可否は区別する。通信回復やmodal消滅だけで元操作の成功としない。
5. 復旧不能な操作を安全に打ち切り、構造化結果・証跡を返す。影響する資源・世代を隔離し、独立した後続作業へ進む。安全離脱は元目的の達成ではない。

監視は観測専用の責務を維持できる。既存の単一writerと実行側の調停を崩さず、投入可否・実行中通知・復旧判断を連携させる方法を設計する。

### 3.3 Readinessと通信

Process identity、GUI観測、bootstrap投入条件、transport handshake、workload前提を区別する。これらを全操作必須の単一段階列にしない。GUI不要の操作にウィンドウ出現を要求しない。dispatcher/native-channelの準備をbootstrapの前提にしない。

PR #487 の vmmap はScripting.pluginのmapを観測するが、ハンドラの登録完了を単独では証明しない。unknown時の猶予後送出を含め、初回投入の安全性をPoC-Bで検証し、危険な見切り送出は代替手段とともに撤去する。観測不能と送信済み操作のUNKNOWNは別である。

script-invocation、in-AE dispatcher、native-channelを比較の基準とする。CEP/CDP、追加native bridge、常駐形態は性能・障害下の可用性・導入負担・OS/AE互換性を踏まえて採否を決める。

### 3.4 非AX観測・実GUI操作

Census、プロセス診断、AX/UIA、撮影、OCRを組み合わせる。観測の失敗は生のエラー・時間・対照観測を残す。画素統計は暗転の手掛かりであり、暗転と権限不足や保護コンテンツを同一視しない。

操作対象はPID、window identity、実要素または視覚的アンカー、構造・幾何、DPI、遮蔽、focusの複合根拠で解決する。OCR文字一致だけのクリック、未知ダイアログへの盲目的入力、座標候補の総当たりは禁止する。送出直前の再観測・mutation lease・認可確認、操作中の必要な再検証、事後条件、キー/マウス/IMEの後処理を共通化する。直前確認はTOCTOUリスクの低減であり完全な排他保証ではない。

Plan Bの対象はダイアログ、CEP、ScriptUI、ネイティブ・独自描画UI、パネルの特定・サイズ変更・配置、Timeline・Project panel・Comp viewer、layer/property/keyframe/effect、メニュー、file dialog、drag/drop、スクロール、テキスト・IME入力、画面撮影・録画。#343〜#346の要求を維持し、代表シナリオで縦切りする。CEP composition protocolと実OS IMEを混同しない。

### 3.5 終了・環境の予防的管理

通常終了、起動前の状態確認、設定汚染の予防、異常終了後の再起動を一つのlifecycleとして設計する。#458のspawn provenance、#466のdirty循環対策を突合し、既存の安全離脱を統合する。

共有環境では設定を無断変更しない。ownedであっても終了・データ破棄の認可は別。隔離環境では管理範囲が実証されたprofileだけを復元候補とする。Golden profileはAE自身が通常生成する差分、認証・ライセンス・権限、共有参照先を考慮し、許可された状態のみ扱う。すべてのprojectの破棄、無条件のSIGKILL、共有Prefsの削除は禁止する。隔離してもデータ損失リスクがゼロとはみなさない。

## 4. 受入契約

| ID | 判定条件 |
| --- | --- |
| AC-01 | 通常公開経路で、部分観測障害時に許可された操作を継続し、必要時に代替・復旧経路が発火する。Skillなしの条件を含む。 |
| AC-02 | 起動modal、script error、通信途絶、AX/UIA不全、撮影不全、異常終了などの代表シナリオで、原因仮説・判断・行動・結果・時間を追跡できる。 |
| AC-03 | 旧UNKNOWNの副作用を重複投入しない。foreign/attached/unknown ownershipへの無認可mutationなし。元データと対象外環境を保護する。 |
| AC-04 | 復旧成功・代替成功・元操作失敗・安全離脱・後続作業継続・人間介入・未実行を分け、規定の目的達成を安全な拒否だけで満たさない。 |
| AC-05 | パネル→サイズ・画像assertion、実入力・IME、AE固有GUI操作、録画とrenderの同一run証跡を、実際のconsumer経路で評価する。 |
| AC-06 | 各工程と全体の事前確定予算、全試行のledger、結果oracle、teardownと残留確認を保存し、固定SHA・tarballに結合する。 |
| AC-07 | OS・AE build・実行モード・画面/権限・操作class別の成立条件、既知の制約、未検証を明示する。PoC結果を製品全体の信頼性とみなさない。 |

既存 [release acceptance spec](../release-acceptance/spec.md) と #436 を包括受入の正本として維持する。採用方式が確定した後に、その正本へシナリオ・判定軸・性能予算を反映する。現行の失敗・非PASSを取り消さない。

## 5. 非目標・未確定事項

新しい汎用GUIフレームワーク、独自OCR/encoder、任意の副作用を完全に巻き戻す仕組み、ae-farmの責務変更は非目標。未知のダイアログを無条件に操作できることも保証しない。人間の意思決定が真に不可欠な場合には証拠付きで限定的にエスカレーションする。

Neonの提案に含まれる具体的なstate型、epoch実装、50ms等の数値、OCR照合、常駐形態、通信方式、Golden profile、各OSの到達性は技術仮説または暫定案。確定する条件は [plan.md](plan.md) に記載する。独立レビュー担当が採否・不足を評価し、設計文書の作成者はその評価を代行しない。
