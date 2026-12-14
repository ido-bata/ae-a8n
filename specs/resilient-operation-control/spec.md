# AE自律操作ランタイムの再構成仕様

- 状態: Accepted — #492 の突合・技術選定・確定差分記録（[decisions.md](decisions.md)）により昇格。実用性受入・公開承認ではない
- 達成目標・完了判定: [goal.md](goal.md)
- Program: [#337](https://github.com/ido-bata/ae-a8n/issues/337)
- 設計整備: [#490](https://github.com/ido-bata/ae-a8n/issues/490)
- 実装突合・技術選定ゲート: [#492](https://github.com/ido-bata/ae-a8n/issues/492)
- 技術選定・実装計画: [plan.md](plan.md)
- 外部設計レビュー（履歴資料・規範ではない）: [Neon 改訂仕様 v2](../../docs/evidence/release-0-7-0-review/neon-revised-design-v2.md)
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
  C --> X[Execution and lease store]
  C --> R[Execution and recovery routing]
  S[Observation-only supervisor] --> V[Observation store]
  V --> C
  S --> O[Independent observation channels]
  R --> T[AE transports / scoped native input]
  O --> H[AE and OS]
  T --> H
  C --> E[Trace / evidence / terminal outcome]
```

### 3.1 状態と権限

状態の権威を以下の二つの論理ストアに分け、各ストアに単一writerを置く。既存のsupervision phaseはライフサイクルの投影として維持できる。単一enumを全能力の真偽に利用しない。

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

#### 書き込み権威

| 論理ストア | 単一writer | 正本となる事実 |
| --- | --- | --- |
| Observation Store | monitor leaseを保持するmonitor | process identityの観測、census/AX/UIA/capture/OCR、readiness/transportの観測値、hygieneの観測値、heartbeat、観測revision・時刻 |
| Execution & Lease Store | Operation Controller / dispatch serializerとして調停された実行側writer | session epochとprovenance参照、対象・隔離・認可の確定記録、mutation lease、request ID・effect scope、投入/IN_FLIGHT/UNKNOWN/照合結果、終了・dirty処置記録 |

二つのストアは論理的な権威境界であり、新規DBや常駐プロセスを必須にしない。既存のmutation lease、provenance、request/result envelopeが持つ権威を移管・重複実装せず、実行側writerはそれらの正規契約を通して調停する。monitorは認可の発行、leaseの獲得、投入や結果確定、復旧操作を行わない。実行側は観測ストアの事実を書き換えない。観測値と実行側の判断・処置を別々に保存する。

両者をsession epoch・process identity・request ID（該当する場合）で結合する。実行側が世代を確定し、monitorは帰属を照合した観測のみを当該世代として公開する。writer交代・lease失効後の旧writer書き込み、古い世代の通知・入力・結果による新世代の更新を拒否する。旧世代の権威ある遅延結果は旧requestの照合にのみ利用する。観測revisionと発行元、鮮度、期限、不明・矛盾・複合障害を表現する。スナップショットが古い・不整合・欠落の場合は、その情報を必要とする操作だけを拒否または再観測する。共有状態の参照だけで安全性を保証せず、投入直前に対象・認可・mutation lease・世代を再確認する。具体的なschema、永続化・fencing方式、既存provenanceとの移行は #492 で確定する。

### 3.2 操作制御

各操作について目的、必須能力、候補経路、effect class、対象、認可、結果oracle、時間・試行予算を定義する。任意スクリプトを安易にread-onlyまたはidempotentと宣言しない。既存のrequest ID/envelope/dispatch serializationを再利用する。

制御の順序は以下とする。

1. 操作前に前提を評価し、健全な経路で実行する。
2. 必要な能力が劣化している場合、同じ目的・意味・安全境界を満たす別経路へ切り替える。GUI入力の検証をAE内部APIで置換しない。
3. 異常発生時には残り期限内で観測・分類し、認可済みの復旧経路を選択する。実行中の待機は監視と連携し、単なるtimeout満了待ちにしない。進捗中の正当な処理を異常と誤認しない。
4. 結果不明の副作用は照合が成立するまで再送しない。再実行の可否と別の独立操作の可否は区別する。通信回復やmodal消滅だけで元操作の成功としない。
5. 復旧不能な操作を安全に打ち切り、構造化結果・証跡を返す。影響する資源・世代を隔離し、独立した後続作業へ進む。安全離脱は元目的の達成ではない。

#### 実行中の通知

実行側は投入前から終了・照合までObservation Storeの該当世代を購読する。イベント通知、または期限内の短周期購読を利用し、revision更新・monitor lease失効・観測鮮度超過・対象消失・異常検出を、transport応答や通常timeoutとは独立した待機解除の入力とする。更新を受けたら現在のrequest・影響範囲・残り期限・認可を再評価する。購読開始と初期snapshot取得の間の更新、通知欠落・重複・順序逆転・旧世代の通知を扱い、欠落時はsnapshot再取得で整合させる。通知は診断・経路再評価を促すもので、host側の処理停止や未送出を証明しない。送出済み操作を勝手に再送せず、元の結果の回収・照合を維持する。検出から実行側再評価までの遅延にも有限予算を設ける。

#### UNKNOWNの影響範囲と継続条件

操作契約に読み書きする資源・依存関係・effect scopeを宣言する。不明な任意スクリプトは影響を狭く推定せず、sessionまたは共有資源まで保守的に拡張する。

| Scope | 継続条件 |
| --- | --- |
| Target-scoped | 同一作業コピー・project・comp等の影響対象と、それに依存する成果物への副作用操作を保留。権威あるreadback/結果照合、または認可済みの作業コピー破棄・既知状態からの再生成で解除する。再生成は旧UNKNOWNの成功を意味しない。照合用read-onlyは許可条件を満たす場合に実行する。 |
| Session-scoped | process/transportの状態・実行中request・共有session資源の影響が不明なら同一sessionでの通常操作を保留。read-only疎通と実行中操作の停止/整合を再証明、または認可済みterminate後に消失証明しrebuildして新世代を確立する。単なるping成功では汚染された作業コピーを解除しない。 |
| Independent work | 別作業コピー・別テスト・別sessionで、影響対象や共有資源、出力、入力、未解決requestに依存しないことを確認して継続する。同一sessionを再利用する場合はsession健全性と影響範囲の解消が必要。別sessionでも共有資源への影響が未解決なら独立としない。 |

依存関係を証明できない操作は隔離し、無関係な作業まで一律停止しない。元requestのUNKNOWN、後続の継続可否、後続の実結果を別々に記録する。ae-testでは旧context失効・新規fixtureと元テスト結果を維持する。

### 3.3 Readinessと通信

Process identity、GUI観測、bootstrap投入条件、transport handshake、workload前提を区別する。これらを全操作必須の単一段階列にしない。GUI不要の操作にウィンドウ出現を要求しない。dispatcher/native-channelの準備をbootstrapの前提にしない。

PR #487 の vmmap はScripting.pluginのmapを観測するが、ハンドラの登録完了を単独では証明しない。unknown時の猶予後送出を含め、初回投入の安全性をPoC-Bで検証し、危険な見切り送出は代替手段とともに撤去する。観測不能と送信済み操作のUNKNOWNは別である。

script-invocation、in-AE dispatcher、native-channelを比較の基準とする。CEP/CDP、追加native bridge、常駐形態は性能・障害下の可用性・導入負担・OS/AE互換性を踏まえて採否を決める。

### 3.4 非AX観測・実GUI操作

Census、プロセス診断、AX/UIA、撮影、OCRを組み合わせる。観測の失敗は生のエラー・時間・対照観測を残す。画素統計は暗転の手掛かりであり、暗転と権限不足や保護コンテンツを同一視しない。

操作対象はPID、window identity、実要素または視覚的アンカー、構造・幾何、DPI、遮蔽、focusの複合根拠で解決する。OCR文字一致だけのクリック、未知ダイアログへの盲目的入力、座標候補の総当たりは禁止する。送出直前の再観測・mutation lease・認可確認、操作中の必要な再検証、事後条件、キー/マウス/IMEの後処理を共通化する。直前確認はTOCTOUリスクの低減であり完全な排他保証ではない。

Plan Bの対象はダイアログ、CEP、ScriptUI、ネイティブ・独自描画UI、パネルの特定・サイズ変更・配置、Timeline・Project panel・Comp viewer、layer/property/keyframe/effect、メニュー、file dialog、drag/drop、スクロール、テキスト・IME入力、画面撮影・録画。#343〜#346の要求を維持し、代表シナリオで縦切りする。非テキストUIにはテンプレート・相対幾何・レイアウト＋視覚照合を候補とし、実際の操作到達と事後oracleを必要とする。CEP composition protocolと実OS IMEを混同しない。OS入力ソース、実キー入力、未確定/変換/確定/取消の観測可能範囲、確定文字列と状態復元を個別に記録する。

#### Foreign Focus Yield

共有環境では人間・通知・他アプリによるfocus/前面/遮蔽の変化を検出した時点で新規入力を中断する。自分が押下したキー・修飾キー・マウスボタンのみを安全な経路で解放し、drag/IMEの中断・cleanup結果を確認する。対象外アプリへの追加入力や人間の入力状態の書換えを避け、解放・取消の安全性や結果が証明できなければ残留/UNKNOWNとして記録する。途中まで入力した操作を未実行扱いしない。

共有環境での既定は即譲歩（無断の再前面化0回）。明示的に許可された再取得条件、有限時間・回数、対象とfocusの再証明、前回結果の照合がすべて成立する場合のみ再開できる。人間の操作を奪い続けない。対象操作をBLOCKED_FOREIGN_FOCUS等の型付き結果で離脱でき、独立作業や非GUI経路は継続できる。隔離環境でもforeign割込みを無視せず同じ帰属・入力安全性契約を維持する。

**確定差分（#509 実装済み分）**: 観測文書は `observationCapabilities` で経路別可用性（census/accessibility/capture/ocr/dialog-perception/process、state+鮮度）を保持し、tick が実際に使った経路だけを更新する（未報告は absent であり `ok` と見なさない）。capture 品質判定は file size>0 から PNG 画素統計（黒画面率・平均輝度・支配色）へ強化済み。FFY の型付き離脱は `blocked-foreign-focus`（他 pid が focus 奪取）と `focus-lost`（同一 pid 内の移動/読取不能）に分離され、中断時は自前押下のみ cleanup 経路で解放する。modal は census+OCR 検出を維持しつつキー送出による自動 dismiss は契約化しない（CGEvent Return は AE modal に無効・crash 実測 — これは一方式の不成立であり復旧要求の撤回ではない）。modal-blocked の回復は自律経路が既定: 所有権証明済み session では認可済み terminate→rebuild（AppStates scrub で crash-repair の再発を防ぐ）を通常公開経路として実行し、auto-safe class は計測済み press を使う。人間判断は consent/データ系 class（licence・sign-in・未保存変更）・所有権未証明・認可済み再起動の反復でも同一 class が残る場合に限定する（goal G2）。

**確定差分（#509 channel matrix 実測、2026-12-02）**: AE 2027 通常GUIセッションの docked Timeline に対し、session-tap / hid-tap の CGEvent ドラッグ・クリックは `comp.time` を実際に変化させる（frame 0→299、CTI click jump を実測）。`CGEventPostToPid`（SkyLight `SLEventPostToPid`・public `postToPid`、window stamp・SLPS focus record 付き）は mouse では mechanism-absent のまま — ADR-0010 amendment の per-surface channel ladder に記録。成立の前提条件も実測済み: Timeline panel は `Window > タイムライン` で対象 comp に bind されている必要があり（`(なし)` bind では comp.time 不変）、comp.time が反応する ruler strip は bottom panel group 内の ~10pt 高に限定される。座標 tap はその点の topmost window に着弾するため、foreign window topmost では Foreign Focus Yield で送出しない（実機で Teams WebView overlay・別 AE instance による全 probe yield を確認）。ruler geometry の locator は `scripts/poc/timeline/calibrate.mjs` の comp.time-guided calibration（y-band sweep → frames-per-px → click origin）で導出する。panel group の位置同定には workspace XML の dock tree（`ModifiedWorkspaces-<locale>/UserWorkspace*.xml`、prop.map 形式、実機検証済み）を使い、`Sub*Vis=false` の collapsed branch に bind 済みでも到達不能な panel があることを診断できる — 実際に デフォルト workspace では Timeline group が collapsed で 20+ sweep が mechanism-absent となった根本原因だった（#603、PR #604）。workspace XML は panel group の概算 rect までを与え、ruler strip の正確な y・frames-per-px・time origin は引き続き comp.time sweep で実測する。証拠: `docs/evidence/realhost-2026-12-02/timeline-channel-matrix-509-manual.json`、`timeline-calibrate-509-run*.json`。

#### cursor-motion を伴う入力 class（#603 で定義）

session-tap / HID-tap の CGEvent mouse は対象座標へ実カーソルを移動させ、gesture の到達には対象 window の topmost/frontmost が必要になる。cursor を動かさず app を activate しない既存の cleared class（AXPress・`CGEventPostToPid`）とは別の認可 class であり、次を契約とする。

- **class 宣言**: operation class が cursor-motion を必要とすることを明示し、gate 判定・capability・証跡のいずれにも記録する。cursor 移動の有無を曖昧にしたまま cleared class の vehicle を使い回さない。
- **認可**: `allowConsoleSession` 系の console-session 許可は「その session で動かしてよい」の層であり、本 class はさらに「人間のポインタが実際に動く」ことへの明示的許可を要する。A-SAFETY class 判定と opt-in の両方が揃うまで既定は refuse。
- **範囲**: gesture は宣言済みの座標・領域・segment 数に限定する。segment ごとに対象点の topmost を再検証し、foreign window を検出したら新規 segment を中断して最後の検証済み地点で解放する。無断の再前面化は 0 回（前項の FFY と同じ）。
- **事後**: 実際に投稿した segment と中断位置を証跡へ残す。途中中断・成否不明は `indeterminate` であり resend しない。
- **未決**: ジェスチャ前のカーソル位置の保存・復元は現行 vehicle に存在しない。復元を本 class の条件にするかは A-SAFETY 判定の論点とし、実装されるまでは「カーソルは gesture 後に対象座標付近へ残る」ことを capability の正直な記述とする。

本 class の定義は認可枠組みの確定であり、個別 op class の permit ではない。timeline mutation（#603）の gate 反転には別途 A-SAFETY 判定と real-host 証跡が必要。

### 3.5 終了・環境の予防的管理

通常終了、起動前の状態確認、設定汚染の予防、異常終了後の再起動を一つのlifecycleとして設計する。#458のspawn provenance、#466のdirty循環対策を突合し、既存の安全離脱を統合する。

共有環境ではForeign Focus Yieldを適用し、設定を無断変更しない。ownedであっても終了・データ破棄の認可は別。隔離環境では管理範囲が実証されたprofileだけを復元候補とする。Golden profileはAE自身が通常生成する差分、認証・ライセンス・権限、共有参照先を考慮し、許可された状態のみ扱う。すべてのprojectの破棄、無条件のSIGKILL、共有Prefsの削除は禁止する。隔離してもデータ損失リスクがゼロとはみなさない。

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

既存 [release acceptance spec](../release-acceptance.md) と #436 を包括受入の正本として維持する。採用方式が確定した後に、その正本へシナリオ・判定軸・性能予算を反映する。現行の失敗・非PASSを取り消さない。

### 追加の契約検証

- AC-08（FR-01/02/03/04）: 二つのwriter権威、世代fencing、通知欠落・重複・lease失効、異常通知による有限時間内の再評価を検証する。通知だけで送出済みrequestをキャンセル済みとみなさない。
- AC-09（FR-04/08）: target/session/shared-resourceのUNKNOWNで依存作業を阻止し、証明された独立作業を継続できることを正負例で検証する。
- AC-10（FR-03/06/08）: focus割込み、drag/IME中断、押下状態の解放と結果照合、無断の再前面化なしを検証する。

## 5. 非目標・未確定事項

新しい汎用GUIフレームワーク、独自OCR/encoder、任意の副作用を完全に巻き戻す仕組み、ae-farmの責務変更は非目標。未知のダイアログを無条件に操作できることも保証しない。人間の意思決定が真に不可欠な場合には証拠付きで限定的にエスカレーションする。

Neonの提案に含まれる具体的なstate型、epoch実装、50ms等の数値、OCR照合、常駐形態、通信方式、Golden profile、各OSの到達性は技術仮説または暫定案。確定する条件は [plan.md](plan.md) に記載する。外部レビュー原文は履歴資料として保全する。規範は本仕様とplan.mdであり、原案の単列Readiness、所有権と隔離の合成型、固定SLO、無条件の終了・設定復元・安全離脱の成功扱いは採用しない。#492 で現行資産との突合、技術選定、既存正本への確定差分を記録し、ProposedからAcceptedへの移行条件を満たす。新たな第三者レビュー待ちを進行条件に追加しない。Acceptedは技術設計の確定であり実用性受入・公開承認ではない。
