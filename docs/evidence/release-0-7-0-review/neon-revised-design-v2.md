本セッションの対話環境からはローカルリポジトリおよびGitHubへ直接アクセスできないため、ファイルの直接編集・Issue起票・実機コマンド実行はローカル側エージェント（Claude Code等）で実施する必要がある。

以下に、提示された6つの修正方針をすべて統合した **改訂技術設計仕様（v2）**、**既存資産の維持・変更・撤去マトリクス（未確認コードとの突合指定含む）**、**`#337`・Spec・ADR への反映案**、および **Spec Kit 粒度の Issue 起票仕様書（PoC-A〜E と依存実装群）** を整理する。

---

## 1. 改訂アーキテクチャ（v2）：6つの修正方針の統合

### 1.1 独立状態軸（Multi-Axis State Vector）と操作単位の実行可否判定

システム全体を単一の排他的状態enum（`READY` / `ENV_DEGRADED` 等）に潰すと、直交する障害の組み合わせ爆発を招き、さらに「一部の観測軸が劣化しただけで正常な内部通信操作まで一律停止する」過剰停止を引き起こす。

`monitor.ts` が単一writerとして永続化する状態は **8つの独立した状態軸（State Vector）** として保持し、**実行しようとする個別の操作（Operation）ごとに必要な軸の述語（Precondition）を評価して可否を決定する**。

| 状態軸 | 保持する値（直交ドメイン） | 主な観測ソース |
| --- | --- | --- |
| **`process`** | `ABSENT` | `SPAWNING` | `ALIVE_UNRESPONSIVE` | `ALIVE_RESPONSIVE` | `TERMINATING` | `spawn_provenance`（PID + start_time）、`sample` |
| **`ownership`** | `UNOWNED` | `MANAGED_ISOLATED` | `MANAGED_SHARED` | `EXTERNAL_SHARED` | `#458` provenance、`ADR-0003` 実行モード |
| **`readiness`** | `R0_PROCESS_ALIVE` | `R1_WINDOW_MAPPED` | `R2_CHANNEL_BOOTSTRAPPED` | `R3_DISPATCHER_READY` | `R4_WORKLOAD_READY` | WindowServer census、段階的ハンドシェイク |
| **`comm`** | `DISCONNECTED` | `BOOTSTRAP_ONLY` | `HEALTHY` | `DEGRADED_LATENCY` | `BLOCKED_OR_TIMED_OUT` | `dispatcher` / `native-channel` / `script-invocation` |
| **`observation`** | サブ軸ごとに独立保持：<br>

<br>• `census`: `AVAILABLE` | `UNAVAILABLE`<br>

<br>• `ax`: `TRUSTED_HEALTHY` | `PARTIAL_OR_FLAPPING` | `UNEXPOSED_OR_UNTRUSTED`<br>

<br>• `capture`: `CLEAR` | `TRANSIENT_BLANK` | `OPAQUE_OR_DENIED`<br>

<br>• `ocr`: `AVAILABLE` | `UNAVAILABLE` | `#321` / `#451` / `#462` + リファレンス窓対照プローブ |
| **`input_auth`** | `AUTHORIZED_ISOLATED` | `AUTHORIZED_BOUNDED` | `BLOCKED_FOCUS_CONFLICT` | `REVOKED_OR_NON_GUI` | 所有権契約、GUIセッション・TCC・最前面窓検証 |
| **`hygiene`** | `CLEAN` | `DIRTY_SHUTDOWN_PRESENT` | `PROFILE_DRIFT` | `#466` 終了台帳、プロファイル整合性 |
| **`last_exec`** | `NONE` | `COMPLETED` | `IN_FLIGHT(req_id, effect_class)` | `UNCERTAIN_UNKNOWN(req_id, effect_class)` | 実行台帳（Effect Class契約） |

#### 操作単位の実行可否判定（Per-Operation Guard Evaluator）

各操作は実行前に `OperationSpec`（`op_id`, `primary_channel`, `fallback_channels`, `effect_class`, `requires_gui`, `mutates_profile`）を宣言し、Pre-Dispatch Gate が状態ベクトルと突き合わせる。

* **例1（コンポ操作・スクリプト評価）**: `ax == UNEXPOSED_OR_UNTRUSTED` かつ `capture == OPAQUE_OR_DENIED` であっても、`process == ALIVE_RESPONSIVE`、`readiness >= R3_DISPATCHER_READY`、`comm == HEALTHY` であれば **`ALLOW`（そのまま継続）**。AXや撮影の劣化に引きずられない。
* **例2（GUIパネル操作 `#337 Plan B`）**: `ax == PARTIAL_OR_FLAPPING` だが `census == AVAILABLE` かつ `capture == CLEAR` かつ `input_auth in {AUTHORIZED_ISOLATED, AUTHORIZED_BOUNDED}` であれば、**`REROUTE(non_ax_visual_gui)`** として視覚・構造アンカー経路へ自動切替。
* **例3（直前操作が `UNCERTAIN_UNKNOWN` の場合）**: 後続が `NON_IDEMPOTENT` かつ未検証なら **`BLOCK_AND_RECONCILE`**（再送禁止・事後状態照合を強制）。

---

### 1.2 4段階判断ラダー（Resolution Ladder）

観測劣化（旧 `ENV_DEGRADED` 相当）や `DIRTY_SHUTDOWN_PRESENT` を検知しても、即座に停止（Abort）してはならない。必ず以下の **4段階の優先順位** で評価・遷移する。

```text
[異常・劣化・Dirty検知]
   │
   ├─ Tier 1: 利用可能な経路での継続 (Continue on Healthy Axes)
   │    └─ 対象操作が依存する軸が健全なら、他軸の劣化や過去Dirty履歴を無視して続行
   │
   ├─ Tier 2: 代替経路への切替 (Switch to Alternate Path)
   │    └─ 依存軸が劣化している場合、同一目的を達成できる別軸へ切替
   │       (例: AX非露出 → Census+Capture+OCR / Capture暗転 → AXまたは認可済みショートカット /
   │        主チャネル遅延 → 生存中の補助チャネル ※UNKNOWN再送禁止は厳守)
   │
   ├─ Tier 3: 認可済み環境復旧 (Authorized Environment Recovery)
   │    └─ 継続・代替が不可で、現在の ownership / isolation / auth 契約で許可された
   │       復旧手段がある場合のみ実行
   │       (例: isolated-userでのプロファイル復元再起動 / MANAGED_SHAREDでのGraceful Quiesce
   │        ・#458 provenance安全終了・境界内既知モーダル解消)
   │
   └─ Tier 4: 安全離脱 (Safe Exit with Structured Evidence)
        └─ Tier 1〜3 がすべて不成立（共有環境での無断設定変更が必要、全観測軸喪失でGUI必須操作、
           未知Tier-3認証ダイアログ等）の場合のみ、副作用を残さず構造化診断を返して離脱

```

---

### 1.3 段階化Readiness（R0〜R4）と非循環Bootstrap

「内部チャネルが応答すること」を唯一のReadinessにすると、**内部チャネルを初期化・接続する（Bootstrap）操作自体がReadiness未達で拒否される循環依存**が生じる。Readinessを5段階に分離し、各段階の成立条件と許可操作を切り離す。

| 段階 | 達成条件（すべて客観検証可能） | この段階で許可される操作（Bootstrap含む） | PR #487（`vmmap`）の位置づけ |
| --- | --- | --- | --- |
| **`R0_PROCESS_ALIVE`** | `spawn_provenance`（PID + start_time）の一致確認 | プロセス死活監視、スプラッシュ前のOSレベル起動阻害モーダル解消 | 対象外 |
| **`R1_WINDOW_MAPPED`** | WindowServer census で管理対象PIDのUIウィンドウ出現を確認 | 起動時ダイアログ（BirthPrefs/クラッシュ確認）の解消、**R2 Bootstrapハンドシェイクの送出** | `Scripting.plugin` 未マップ間はR2プローブ間隔を広げる **ポーリング抑制ヒント** としてのみ利用 |
| **`R2_CHANNEL_BOOTSTRAPPED`** | 内部トランスポート（ソケット/ファイル/AppleEvent等）が確立し、**AE DOM非依存のBootstrap Ping** に `session_epoch + nonce` で応答 | `in-AE dispatcher` のハンドラ登録要求、機能Capability照会 | **廃止**：`vmmap` が `unknown` でも猶予後に見切り発車で次段階へ進める挙動は完全撤去 |
| **`R3_DISPATCHER_READY`** | `in-AE dispatcher` がメインスレッド上で登録完了し、AE内部DOMへの副作用ゼロ照会に応答、かつブロッキングモーダルなし | プロジェクト読込（`open`）、新規プロジェクト生成、非破壊クエリ | 完了済み（R2通過後のAE内部検証で確定） |
| **`R4_WORKLOAD_READY`** | `R3` に加え、隔離ワークスペース上の対象プロジェクト読込完了・未解決エラーなし | コンポ編集、エフェクト操作、レンダリング、検証テスト本実行 | 完了済み |

* **循環依存の解消原理**: R2 Bootstrapハンドシェイクは `readiness >= R1_WINDOW_MAPPED` のみを要求し、`R2`/`R3` を前提条件に含めない。これにより初期化チャネルが自らを疎通させることができる。

---

### 1.4 `#337` Plan B 共通非AX観測・実GUI操作基盤

非AXの視覚・構造観測（`#321` / `#451` / `#462`）を「起動時モーダル解消専用」に閉じ込めず、**`#337` Plan B の実GUI操作全般（パネル、タイムライン、ツールバー、カスタムDVAコントロール、ダイアログ）を支える共通基盤（Unified Non-AX GUI Substrate）** として設計する。

1. **Capture Quality Gate（暗転3分類ゲート）**:
* 撮影直後にリファレンス対象（メニューバー / Finder / 既知可視マーカー）とAE対象窓の画素統計（平均輝度・分散・非ゼロ率）を比較し、OCR前に3分類する：
* **環境・セッション暗転**（リファレンスも暗転）：`observation.capture = OPAQUE_OR_DENIED` へ設定 → 判断ラダー（AX等への代替経路、不可なら安全離脱）へ。
* **一時的未描画**（リファレンス正常・AE窓のみ初期未描画）：短時間リトライ（最大3回）。
* **恒常的撮影不能窓**（リファレンス正常・AE対象窓のみ暗転/非公開レイヤー）：`observation.capture = OPAQUE_OR_DENIED` とし、AX代替または `sample` スタック補助＋安全離脱へ倒す（暗転画像への盲目クリック禁止）。




2. **Unified Target Resolver（汎用ターゲット解決器）**:
* モーダルボタンだけでなく任意のGUI要素を `GuiTargetSpec`（`window_scope`: `MAIN` / `PANEL` / `MODAL`、`anchor_rules`、`control_geometry`）として記述する。
* **解決チェーン**: (1) Bounded AX（短タイムアウト） → (2) WindowServer窓境界 ＋ 視覚アンカー（OCR文字位置＋ボタン/コントロール矩形エッジ検出＋論理/物理DPIスケール動的算出） → (3) フォーカス確定後の既知ショートカット。
* 単なる「画面内のどこかに文字がある」という単純OCR一致によるクリックは禁止し、**ウィンドウ範囲・相対構造・コントロール矩形の複合根拠（Multi-Evidence Grounding）** を必須とする。


3. **Grounded Input Executor（共通入力実行器）**:
* `click` / `double_click` / `drag` / `type_text` / `key_chord` を統一インターフェースで提供。
* 入力送出直前（50ms以内）に WindowServer census を再確認し、`kCGWindowNumber`・最前面所有権・`kCGWindowBounds` の不変性（TOCTOU防止）を検証した上で送出し、アクション固有の事後条件（UI変化・窓消滅・内部状態変化）を照合する。



---

### 1.5 共有環境での実用性維持と所有権・隔離・認可契約

`ADR-0003`・`#458`・`#466` の契約に従い、共有環境（`MANAGED_SHARED`）を一律に「異常即停止」にせず、**認可境界内で最大限に作業継続できる契約** とする。

| 対象操作 | `MANAGED_ISOLATED`（`isolated-user`） | `MANAGED_SHARED`（共有環境・自前spawn） | `EXTERNAL_SHARED`（既存起動アタッチ） |
| --- | --- | --- | --- |
| **AE内部操作（非破壊・隔離作業dir対象）** | 許可 | 許可 | 認可済み範囲のみ許可 |
| **原本プロジェクトの上書き・破壊的変更** | 禁止（隔離コピーのみ操作） | 禁止（隔離コピーのみ操作） | 禁止 |
| **`#337` Plan B 共通GUI操作** | 許可（ウィンドウ境界内） | 許可（自前PIDウィンドウ境界内＋最前面一致時のみ） | 読み取り・非破壊のみ |
| **既知安全モーダルの解消**（フッテージ警告、スクリプトalert等） | 許可 | 許可（非破壊選択肢のみ） | 許可（非破壊選択肢のみ） |
| **Graceful Quiesce 終了 / `#458` provenance終了** | 許可 | 許可（**自前 `spawn_provenance` 一致PIDのみ**） | **禁止**（他者プロセス保護） |
| **Dirty終了履歴（`#466`）発生時の起動** | Pre-Launch Gateで隔離PrefsをGolden復元して起動 | **Prefs書き換えは禁止。そのまま起動を試行**し、モーダル不発生または非破壊モーダル解消で継続可能なら続行。Prefs変更が必須な場合のみ安全離脱 | 対象外 |
| **グローバルAE環境設定（Prefs）の復元・削除** | **許可**（隔離ユーザー領域限定） | **禁止**（共有環境保護契約） | **禁止** |

---

### 1.6 二段階の性能予算確定と検証の分離

1. **Stage 1：少数対照PoC（技術的成立性の白黒判定・各 $N=3 \sim 5$）**:
* 目的は「技術経路が成立するか」「障害原因の切り分けが可能か」の確認と、**実測レイテンシ分布（p50 / p95 / tail）の取得**。
* 仮説としてのガードレール上限（例：観測プローブ 150ms、単発AX 300ms 等）は置くが、**最終的な製品性能予算はPoCの実測データから確定する**。
* **失敗時ルール**: 個別のPoCが失敗した場合、リトライ回数や待機時間を増やして無理に通過させない。直ちに**仮説・方式の再評価**へ移行する。


2. **Stage 2：`#436` 包括受入試験（信頼性・性能SLOの最終証明）**:
* `#436` は包括受入の正本として維持するが、**全PoC完了および差分実装統合が完了するまでattemptの反復を再開しない**。
* 再開時はPoCで確定した「固定候補」を用い、全試行ledger・工程別時間・teardown・異常注入シナリオによって、実測確定した性能予算と信頼性SLOの達成を証明する。



---

## 2. 既存資産の「維持・変更・撤去」突合マトリクスと要確認箇所

未閲覧のコード細部については断定を避け、突合対象を**ファイル・関数・データ項目**の粒度で指定する。

| 対象資産 | 判定 | 維持・変更・撤去の具体的内容 | 突合確認すべきファイル・関数・データ項目 |
| --- | --- | --- | --- |
| **`ADR-0005` / `src/supervision/monitor.ts` / `detached.ts**` | **維持＋拡張** | • **維持**: 単一writer、monitor lease、永続状態、detached supervisor構造<br>

<br>• **変更**: 状態スキーマを「単一状態enum」から「8つの独立状態軸ベクトル」へ変更。`Pre-Dispatch Gate`（操作単位の実行可否判定）と `Resolution Ladder` を追加 | • `docs/adr/0005-*.md`（責務境界記述）<br>

<br>• `src/supervision/monitor.ts`・`detached.ts` の状態書き込み関数、lease更新関数、永続状態型定義（JSON/SQLiteフィールド一覧） |
| **`PR #487`（`vmmap` による `Scripting.plugin` 確認）** | **変更＋一部撤去** | • **撤去**: `unknown` 判定後の固定猶予＋従来実行経路へのフォールバック（未準備AEへの見切り投入）<br>
<br>• **変更**: `R1 -> R2` 移行時のポーリング抑制ヒント（未マップ時はプローブ間隔を延ばす最適化）へ格下げし、`R2/R3` 判定から除外 | • PR #487 変更ファイルの `vmmap` 実行関数、パース処理、`unknown` 分岐後のタイムアウト定数とフォールバック呼び出し元 |
| **`#321` / `#451` / `#462`（Census・撮影・OCR・Dialog Perception）** | **維持＋汎用化** | • **維持**: WindowServer census、非AXウィンドウ撮影、OCR基板<br>

<br>• **変更**: (1) OCR前段に `Capture Quality Gate`（リファレンス対照暗転3分類）を追加、(2) モーダル専用から `#337 Plan B` 共通GUIターゲット解決器へ拡張、(3) 単純OCR一致クリックを禁止し複合根拠（窓範囲＋構造＋幾何）を必須化 | • WindowServer census 取得関数（`CGWindowListCopyWindowInfo` 等）、キャプチャ関数（使用API種別）、AXクエリ関数（タイムアウト設定有無）、OCR・モーダル判定関数<br>

<br>• 実機暗転時の画像統計・census出力・AX生エラーコードログ |
| **`#458`（`spawn provenance` ベース安全離脱）** | **維持＋統合** | • **維持**: `spawn provenance` による管理対象プロセスの厳密識別と安全終了<br>

<br>• **変更**: Readiness段階化（R0〜R4）と4段階判断ラダーの Tier 3/4 に統合し、共有環境（`MANAGED_SHARED`）でも自前spawnプロセスに限り安全終了を許可 | • `#458` 関連ファイルの provenance 生成・検証関数、終了シーケンス関数（シグナル種別・待機時間） |
| **`#466`（BirthPrefs 再発循環対策）** | **維持＋契約明確化** | • **維持**: 終了異常に起因する設定破損・BirthPrefs循環の抑制ロジック<br>

<br>• **変更**: `isolated-user` ではPre-Launch時にGolden復元を実行、`MANAGED_SHARED` では設定無断変更を禁止しつつ「Dirty履歴があっても起動継続を試み、非破壊モーダル解消で続行可能なら継続する」契約へ変更 | • `#466` 関連の設定パス一覧、終了処理（Graceful Quiesce有無）、共有/隔離分岐ロジック |
| **`ADR-0003` / `script-invocation` / `dispatcher` / `native-channel**` | **維持＋契約強化** | • **維持**: `local` / `remote` / `isolated-user` 分離、`in-AE dispatcher`、`native-channel`<br>

<br>• **変更**: (1) `R2` Bootstrapハンドシェイク（AE DOM非依存Ping）と `R3` Dispatcher Ready を分離して循環依存を解消、(2) 全コマンドに `request_id` と `Effect Class`（`READ_ONLY` / `IDEMPOTENT_KEYED` / `NON_IDEMPOTENT`）を付与し、`UNKNOWN` 時の盲目再送を禁止 | • `docs/adr/0003-*.md`<br>

<br>• `script-invocation` / `dispatcher` / `native-channel` の送信関数、AE側受信ディスパッチャ、タイムアウト・リトライ処理、プロトコル形式 |
| **`#436`（包括受入基盤）** | **維持（一時凍結）** | • **維持**: 固定候補、全試行ledger、工程別時間、teardown、異常シナリオの正本構造<br>

<br>• **運用変更**: PoC-A〜E完了と実装統合までattempt反復を停止し、再開時にPoC実測から確定した性能予算を反映 | • `#436` の ledger スキーマ、候補定義ファイル、工程別時間計測ポイント、teardown スクリプト |

---

## 3. `#337`・Spec・ADR への反映仕様

既存ドキュメント群には以下の差分構造で反映する。

1. **`ADR-0005`（Supervision & State Management）の改訂**:
* **決定事項の更新**: `monitor.ts` が永続化する状態を単一enumから **8軸の独立状態ベクトル** へ改訂する。
* **ゲート契約の追加**: すべての実行モジュールは投入前に `evaluateOperationGuard(stateVector, operationSpec)` を通過しなければならず、異常時は **4段階判断ラダー（継続 → 代替経路 → 認可済み復旧 → 安全離脱）** に従うことを義務づける。


2. **`ADR-0003`（Execution Environments & Dispatch）の改訂**:
* **所有権×隔離×認可マトリクスの明文化**: `MANAGED_ISOLATED` / `MANAGED_SHARED` / `EXTERNAL_SHARED` ごとの許可操作境界（特に共有環境でのPrefs不変更原則と非破壊継続ルール）を規定する。
* **非循環Bootstrap契約**: 内部チャネル確立（`R2`）とAE DOM準備完了（`R3`）を分離し、`R2` 疎通確認が `R3` に依存しないプロトコルを規定する。


3. **`#337`（Plan B 実GUI操作基盤）および関連Specの更新**:
* `#321` / `#451` / `#462` を「ダイアログ専用モジュール」から **「Plan B 共通非AX観測・操作基盤（Unified Non-AX GUI Substrate）」** へ昇格させ、`Capture Quality Gate`・`GuiTargetSpec`（複合根拠解決）・`Grounded Input Executor`（TOCTOU検証＋事後照合）を共通インターフェースとして定義する。
* `PR #487` のフォールバック撤去を `spec-readiness.md` に明記する。



---

## 4. Spec Kit 粒度の Issue 起票仕様書

### Track 1：技術的成立性の対照実験 PoC（各 $N=3 \sim 5$、失敗時は方式再評価へ移行）

#### Issue `[PoC-A]` 観測劣化（AX flapping・撮影暗転）の原因層分離と対照実験

* **背景・目的**: 実機で継続しているAX非露出・flappingおよび撮影画像暗転が、(1) OS/GUIセッション/TCC権限（再ビルド時のCDHash変化含む）、(2) ウィンドウ生成直後の描画レース、(3) AE固有の恒常的非露出/非公開レイヤー、のいずれに起因するかを少数の対照実験で切り分ける。
* **検証仮説**:
1. 同一タイミング・同一プロセスからリファレンス窓（`Finder` / 自前可視マーカー）とAE窓を同時観測することで、環境由来とAE由来を100%分離できる。
2. 固定署名プローブと現行helperの比較により、TCC/CDHash失効の有無を確定できる。


* **実験手順（対照実験・N=3）**:
1. 現行環境でAX失敗・暗転再現時に、リファレンス窓とAE窓の `AXError` 生コード、所要ms、撮影画素統計（輝度・分散）、`codesign -dv`（CDHash）、`CGSessionCopyCurrentDictionary` を同時記録する。
2. 固定署名最小プローブと現行helperで同一対象を同時取得し比較する。
3. 暗転発生窓に対し150ms間隔×3回の再撮影を行い、一時的描画レースか恒常暗転かを判定する。


* **受入基準（Pass / Fail）**:
* **Pass**: 3試行すべてで原因層が一意に分類でき、`Capture Quality Gate` の3分類ルール（環境暗転 / 一時未描画 / 恒常暗転）が誤分類0で成立する。
* **Fail / 再評価トリガー**: リファレンス対照でも環境暗転とAE恒常暗転を区別できない場合、撮影API方式（`ScreenCaptureKit` vs `CGWindowListCreateImage` 等）または実行セッション構成の再設計へ移行する。



#### Issue `[PoC-B]` 段階化Readiness（R0〜R4）と PR #487 `vmmap` 乖離の対照検証

* **背景・目的**: PR #487 の `vmmap` による `Scripting.plugin` ロード確認と実際のハンドラ準備完了の乖離を実測し、非循環Bootstrap（`R1 -> R2 -> R3 -> R4`）の成立性を確認する。
* **検証仮説**:
1. `vmmap` 検知時刻 $t_{\text{map}}$ と、AE DOM準備完了（`R3`）時刻 $t_{\text{R3}}$ には有意な時間差があり、その間隙へのコマンド投入が通信不能を誘発する。
2. `R1` 成立後にAE DOM非依存の `R2` Bootstrap Ping を先行させ、その後 `R3` 確認へ進むことで循環依存なく確実に初期化できる。


* **実験手順（対照実験・各N=3）**:
1. 起動シーケンスにおいて $t_{\text{R0}}$、$t_{\text{R1}}$、$t_{\text{map}}$、$t_{\text{R2}}$、$t_{\text{R3}}$ のタイムスタンプを計測する。
2. 対照群A（$t_{\text{map}}$ 直後または猶予後投入＝現行PR #487方式）と対照群B（`R2 -> R3` 段階通過後投入）でコマンド成功率・エラー種別を比較する。


* **受入基準（Pass / Fail）**:
* **Pass**: 対照群Bで3/3回循環依存なく `R3` に到達し、初期投入失敗が0件であること。同時に `R0〜R4` 各段階の実測分布（p50/p95）を取得する。
* **Fail / 再評価トリガー**: `R2` Bootstrap Ping 自体がAEメインスレッドをブロックする、または `R3` 判定後も初回コマンドが失敗する場合、Bootstrapトランスポート設計を再評価する。



#### Issue `[PoC-C]` `#337` Plan B 共通非AX GUI操作基盤の到達性・幾何精度対照実験

* **背景・目的**: AX非露出下のモーダルおよび一般GUIコントロール（パネル・ボタン等）に対し、単純OCR一致クリックを排した「複合根拠解決＋境界ロック入力」の到達性と精度を検証する。
* **検証仮説**: WindowServer窓境界＋視覚アンカー（OCR＋コントロール矩形エッジ）＋動的DPIスケール変換により、AXなしで誤差なくGUI操作が成立する。
* **実験手順（対照実験・各N=3）**:
1. 既知ダイアログ（スクリプトalert / 警告）およびAEパネル内UI要素の2種を対象とする。
2. 入力経路3種（(A) 非前面 `CGEventPostToPid`、(B) 前面化＋直前 `CGWindowBounds` 検証後 `CGEventPost`、(C) 前面化後キー送信）を比較する。
3. Retina/非Retina環境での論理・物理座標ズレ（px）と事後状態変化（窓消滅・UI差分）を計測する。


* **受入基準（Pass / Fail）**:
* **Pass**: 採択経路で3/3回ターゲット要素へ正確に到達（誤クリック0、対象窓外送出0）し、事後条件検証で成否を100%判定できること。
* **Fail / 再評価トリガー**: 全入力経路がDVA/DroverカスタムUIに無視される場合、当該UI領域はGUI操作対象外とし、内部API代替または隔離再起動経路へ設計を変更する。



#### Issue `[PoC-D]` 内部通信経路（既存チャネル vs CEP）の性能・モーダル下挙動対照実験

* **背景・目的**: 既存の `in-AE dispatcher` / `native-channel` / `script-invocation` が実測性能とモーダル発生時のタイムアウト分離・解消後復帰を満たすか検証し、CEP導入の要否を客観判断する。
* **検証仮説**: 既存チャネルに `request_id` と軽量Pingを実装することで、新規CEPランタイムを導入せずに実用的なRTTとモーダル後の無再起動復帰が成立する。
* **実験手順（対照実験・各N=3〜10）**:
1. 既存チャネルで (1) 正常時軽量Ping RTT（N=10）、(2) 意図的モーダル発生中の応答挙動（タイムアウト分離できるか）、(3) モーダル解消後の通信自動復帰（N=3）を計測する。
2. 既存チャネルが不合格の場合のみ、比較対象として最小CEP Nodeプローブで同条件を計測する。


* **受入基準（Pass / Fail）**:
* **Pass**: 既存チャネルが実測RTT分布の要件を満たし、かつモーダル解消後3/3回プロセス再起動なしで通信復帰すること（この場合はCEPを採用せず既存改修に決定）。
* **Fail / 再評価トリガー**: 既存チャネルがモーダル後にデッドロックまたは再接続不能になる場合、CEP（別プロセスNode生存分離）への移行を根拠付きで採択する。



#### Issue `[PoC-E]` 共有環境（`MANAGED_SHARED`）と隔離環境（`isolated-user`）の終了・Dirty起動継続検証

* **背景・目的**: `#466` のBirthPrefs再発循環に対し、隔離環境でのプロファイル復元と、共有環境での「Prefs不変更のままの起動継続」が両立することを検証する。
* **検証仮説**:
1. `isolated-user` ではDirty検知時のPre-Launch復元により起動モーダルを完全に抑止できる。
2. `MANAGED_SHARED` ではPrefsを一切書き換えなくても、Graceful Quiesce終了の徹底と起動時非破壊モーダル解消により実用上継続可能である。


* **実験手順（対照実験・各N=3）**:
1. `isolated-user` で `SIGKILL` 後：(A) そのまま再起動 vs (B) Pre-Launch隔離Prefs復元後再起動 を比較。
2. `MANAGED_SHARED` で：(C) Graceful Quiesce終了後再起動、(D) 強制終了後Prefs無変更のまま起動＋非破壊モーダル解消継続 を実施し、共有PrefsのSHA-256ハッシュ不変性を確認する。


* **受入基準（Pass / Fail）**:
* **Pass**: (B)(C)で3/3回 `R3_DISPATCHER_READY` 到達、(D)で共有Prefsハッシュ100%不変かつ安全継続または規定の安全離脱が機能すること。
* **Fail / 再評価トリガー**: 共有環境でPrefs書き換えなしでは高確率で起動不能になる場合、共有環境の保証境界を再定義し `isolated-user` 必須操作の自動ルーティングを強化する。



---

### Track 2：PoC結果に依存する設計・実装 Issue（PoC通過後に順次着手）

#### Issue `[IMPL-1]` 独立状態軸スキーマ・Per-Operation Guard・4段階判断ラダーの実装

* **依存**: `PoC-A`, `PoC-E` 完了
* **対象**: `ADR-0005`, `src/supervision/monitor.ts`, `src/supervision/detached.ts`
* **実装内容**:
* 永続状態スキーマを8つの独立状態軸ベクトルへ移行（単一enum廃止）。
* 操作単位の `evaluateOperationGuard()` と、4段階判断ラダー（継続 → 代替経路 → 認可済み復旧 → 安全離脱）を実装。
* `ENV_DEGRADED` / `DIRTY_SHUTDOWN_PRESENT` による一律停止を削除。


* **受入条件**: 軸ごとの部分劣化（AXのみ不全、Captureのみ暗転、Dirty履歴あり）を注入した単体・結合テストで、ラダー通りの経路選択・継続が100%検証されること。

#### Issue `[IMPL-2]` 段階化Readiness（R0〜R4）と非循環Bootstrapの実装

* **依存**: `PoC-B` 完了、`IMPL-1`
* **対象**: Readiness管理モジュール、PR #487関連コード
* **実装内容**:
* `R0_PROCESS_ALIVE` 〜 `R4_WORKLOAD_READY` の状態遷移を実装し、`R1 -> R2` 非循環Bootstrapハンドシェイクを導入。
* PR #487の「`unknown` 猶予後の従来経路フォールバック」を撤去し、`vmmap` をポーリング間隔ヒントへ格下げ。


* **受入条件**: 未準備状態のAEへ本番コマンドが誤投入されるケースが0件であること。

#### Issue `[IMPL-3]` Capture Quality Gate と `#337` Plan B 共通非AX GUI基盤の統合

* **依存**: `PoC-A`, `PoC-C` 完了、`IMPL-1`
* **対象**: `#337` Plan B 関連実装、`#321` / `#451` / `#462` モジュール
* **実装内容**:
* リファレンス対照による `Capture Quality Gate`（環境暗転 / 一時未描画 / 恒常暗転の3分類）を実装。
* 汎用 `GuiTargetSpec`（複合根拠解決）と `Grounded Input Executor`（直前WindowBoundsロック＋事後照合）を実装し、モーダル解消と一般GUI操作を同一基盤へ統合。


* **受入条件**: 暗転画像に対する盲目クリックが0件であること。AX無効下でも指定のモーダルおよびパネル操作が複合根拠経由で完走すること。

#### Issue `[IMPL-4]` 内部通信の Effect Class 契約・`UNKNOWN` 再送禁止・Graceful Quiesce 実装

* **依存**: `PoC-D`, `PoC-E` 完了、`IMPL-1`, `IMPL-2`
* **対象**: `ADR-0003`, `script-invocation`, `dispatcher`, `native-channel`, `#466` 終了処理
* **実装内容**:
* 全内部コマンドに `request_id` と `Effect Class`（`READ_ONLY` / `IDEMPOTENT_KEYED` / `NON_IDEMPOTENT`）を必須化。`UNKNOWN` 時の再送禁止と状態照合リカバリを実装。
* 終了時の Graceful Quiesce プロトコルと、所有権契約に基づくプロファイル管理（`isolated-user` 復元 / `MANAGED_SHARED` 不変更）を実装。


* **受入条件**: 通信途絶注入時に `NON_IDEMPOTENT` 操作が二重実行されないこと。共有環境のPrefsファイルハッシュが全テストを通じて不変であること。

#### Issue `[IMPL-5]` エージェント単一実行経路の統合と `#436` 包括受入試験の再開

* **依存**: `IMPL-1` 〜 `IMPL-4` すべて完了
* **対象**: エージェント公開ツール層（MCP/CLI）、`#436` 受入基盤
* **実装内容**:
* エージェントの全操作口が `monitor.ts` の状態ベクトル・`evaluateOperationGuard`・判断ラダーを必ず経由するよう単一統合。
* PoC-A〜Eで取得した実測分布に基づき性能予算（SLO）を確定し、`#436` に固定候補として登録。
* 凍結していた `#436` の連続反復・異常注入受入試験を再開し、全試行ledgerと証跡を取得。


* **受入条件**: `#436` の全異常シナリオ（起動異常、AX非露出、撮影暗転、通信途絶、Dirty後再起動）で、確定した性能予算と安全境界を満たして自律完走または規定の安全離脱を達成すること。

---

## 5. 実行順序とガバナンス確認

1. **即時凍結の維持**: `PoC-A` 〜 `PoC-E` が完了し、`IMPL-1` 〜 `IMPL-5` が統合されるまで、`#436` のattempt反復は再開しない。
2. **依存順序**:
* `PoC-A`・`PoC-B`・`PoC-C`・`PoC-D`・`PoC-E`（並行または優先順で実施・各半日以内）
* → Spec / ADR（`#337`, `ADR-0003`, `ADR-0005`）へPoC確定事項を反映
* → `IMPL-1` → (`IMPL-2`, `IMPL-3`) → `IMPL-4` → `IMPL-5`
* → `#436` 固定候補による包括受入試験の再開・完了判定


3. **リリース判断**: 本計画の完了および `#436` 最終受入データの確認までは、リリース承認を行わない。
