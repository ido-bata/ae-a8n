# #337 / release-0-7-0 — 独立レビュー用 dossier

本資料は、Program #337（AE 自律実行・復旧と実機操作／証跡のエコシステム整備、Plan A）の受入過程で蓄積した全記録を、第三者レビューアが**現行設計の根本的欠陥を特定する**ために整理したものである。実装方針の正当化を目的としない。事実・数値・未解決事項をそのまま提示し、評価はレビューアに委ねる。

- 対象 Issue: [#337](https://github.com/ido-bata/ae-a8n/issues/337)（program）、[#436](https://github.com/ido-bata/ae-a8n/issues/436)（RC 包括実機受入）、release PR [#347](https://github.com/ido-bata/ae-a8n/pull/347)
- 対象 candidate: `79030c1`（release-0-7-0、PR #482 merge 後）— attempt-7/8 で使用。attempt-8 は product-equivalent（tarball sha256 同一 `8045955c…`）
- 作成時点: 2026-11-29。実装・反復検証は停止済み。全証跡は `release-0-7-0` に merge 済み

---

## 1. #337 の要求（要約）

詳細は [#337 body](https://github.com/ido-bata/ae-a8n/issues/337) を参照。受入に関係する骨格:

| US | 要求 |
|---|---|
| US-A1 (P0) | crash-repair / script error / 予期しない modal / 通信停止 / クラッシュを、専用ツールの手動選択なしに通常経路で検出・分類・対応。未知 class は記録し OCR 単独でクリックしない |
| US-A2 (P0) | 結果不明の副作用操作は再送禁止。rebuild は消失証明後のみ。旧 UNKNOWN 保持、有限離脱の circuit breaker |
| US-A3 (P0) | owned/attached/unknown・local/remote/isolated の区別維持。対象外 AE・プロジェクト・復旧データを操作しない。OS/Adobe 同意の自動承認禁止 |
| US-A4 (P0) | runtime 事実・試行済み復旧・証跡・構造化 nextActions を CLI/MCP/consumer に提供。根拠のない実行不能判定・即時人間依頼の禁止 |
| US-A5 (P0) | テストの元結果・復旧・再試行・継続可否を分離。連続破損回数/総復旧回数/総時間の circuit breaker。未実行を PASS/SKIP に偽装しない |
| US-B1..B4 (P1) | panel 縦切り / IME / workspace / 証跡録画 — Plan B（本 dossier の主対象は Plan A 側の #436） |

品質ゲート: 「main merge / publish は既存承認境界」「no false-green, unknown/blocked remain explicit」「real macOS/Windows supported lanes」。

## 2. 受入契約

- Spec: [`specs/release-acceptance/spec.md`](../../specs/release-acceptance/spec.md)（#431、ADR-0008）— 固定 candidate（commit SHA + tarball sha256）、公開経路のみ証拠、attempt ledger、性能 budget、保証境界 matrix、teardown verdict、honesty rules
- 監視・復旧契約: [`specs/gui-supervision/spec.md`](../../specs/gui-supervision/spec.md)、[`specs/execution-model/spec.md`](../../specs/execution-model/spec.md)
- 安全性: [`docs/gui-supervision-safety-gates.md`](../../docs/gui-supervision-safety-gates.md)（#338 監査）

## 3. 現行アーキテクチャ（関連箇所のみ）

| 層 | 場所 | 役割 |
|---|---|---|
| Driver/session | `src/driver/driver.ts`, `src/driver/script-invocation.ts` | launch/attach/close、provenance、readiness 分類、timeout 管理 |
| Host script | `host/a8n-host.js`（ES3） | ExtendScript 側の project/quit/close ロジック、invalid-object 耐性 |
| Supervision | `src/supervision/`（probe.ts 等） | detached monitor、census、phase 判定、heartbeat |
| Recovery | `src/driver/recovery.ts` | modal 分類・証拠・nextActions・safe-exit 誘導 |
| Dialog substrate | `src/platform/dialog-taxonomy.ts`, `readings()`/`dialogOcr` | AX ∪ CGWindowList ∪ OCR による全 dialog 観測（#462） |
| AppStates registry | `src/platform/darwin/app-state-registry.ts` | AE の crash-recovery record scrub/sweep（#466/#477） |
| Evidence/recording | `src/evidence/` | record.start/stop、finalize deadline、residue 会計 |
| Provenance | `src/driver/launch-provenance.ts` | spawn 時 provenance、terminate/rebuild の所有権証明 |

## 4. 全 attempt の履歴

| Run | Candidate | 結果 | 支配的ブロッカー |
|---|---|---|---|
| run-1 | 初期 | environment-blocked | BirthPrefs modal（当時は環境扱い） |
| run-2 | — | environment-blocked | 同上。readiness 計装（#444）で `modal-blocked` 分類を確認 |
| attempt-3 | `60523c2` | NOT READY | modal 全 launch 依存 scenario をブロック。**#458 発見**: probe 未通過 host は provenance なしで全 exit 経路 refuse |
| attempt-4 | `fc6f6e3` | NOT READY（best streak 3） | modal 再 arm 13 連続（#466）+ quit-timeout（#464）+ scope bug（#465）。RC-S17 は 52 連続 pass |
| attempt-5 | `51ae4d3` | NOT READY（streak=0） | **#471** close ReferenceError（4/4 再現）+ #472 fake lane + #473 record.stop hang + S5 fixture |
| attempt-6 | `50df892` | **中断**（128 attempts） | **#481**: v26.5.3 fixture → AE 27 conversion notice が quit を 120s ブロック（~26 quit-fail）。BirthPrefs 再 arm はゼロ（#477 sweep 有効） |
| attempt-7 | `79030c1` | **S1 streak 10 達成**、条件付き | fixture を AE-27-native に変換し quit-block 源流除去。**host AX outage** で AX 依存 scenario 未検証 |
| attempt-8 | product-equivalent | environment-blocked | AX outage 継続（TextEdit すら AX window=0）。gate で試行ゼロ中断。RC-S17 safe-exit +2 |

証跡: `docs/evidence/release-0-7-0-rc{,-r2,-r3,-r4,-r5,-r6,-r7,-r8,-s17}/`

## 5. 発見・修正された欠陥の一覧（verification level 付き）

| Issue | 内容 | 修正 | 検証 |
|---|---|---|---|
| #443 | quit 時 dirty project の save prompt stall | fail-fast + HostQuitTimeoutError | real-host |
| #444 | readiness phase 未計装 | phase 分離 + census 証拠 | real-host |
| #450 | supervisor heartbeat 偽 monitor-lost | observation 経路 execFileSync 60s→10s clamp | fake+解析 |
| #451/#452 | AX-invisible modal の証拠・分類欠落 | census capture + readiness observation | real-host |
| #458 | probe 未通過 host の safe-exit 不在 | spawn-time provenance | **real-host 全行程** |
| #462 | dialog 観測基盤不在 | AX∪CGWindow∪OCR substrate + taxonomy | OCR spike + fake |
| #464 | quit-timeout residual hole | successor sweep + 120s budget | real-host（部分的 — #481 で更に判明） |
| #465 | record scope 語彙 bug | harness 修正 + error message | — |
| #466 | modal 再 arm 循環 | terminate/rebuild 時 AppStates scrub | **real-host** |
| #471 | close 後 ReferenceError | invalid-object-tolerant helpers | fake + defect 再現、fix は streak で実証 |
| #472 | dispatcher fake lane heartbeat | fake lane のみ 120s budget | fake |
| #473 | record.stop unbounded hang | finalize 120s deadline + bounded probes | automated test |
| #477 | launch 側 stale record 未 sweep | pre-spawn sweep（live-pid 判定） | **real-host + negative control** |
| #481 | conversion notice が quit ブロック | auto-safe 分類 + quit recovery + 証拠 | real-host（press は console session で refuse） |
| #485 | DoScriptFile cold-start race | awaitScriptable gate（vmmap probe） | real-host smoke |

## 6. 性能計測（RC-S1 pass attempts の step timing）

| step | r6 p50 | r6 max | r7 p50 | r7 max |
|---|---|---|---|---|
| launch+handshake-readiness | 45s | 347s | **6s** | 11s |
| capabilities | 2s | 59s | 0s | 0s |
| version | 13s | 67s | 0s | 6s |
| openProject+state | 32s | 159s | 1s | 11s |
| comps | 13s | 71s | 0s | 1s |
| renderFrame | 42s | 344s | 1s | 10s |
| close | 16s | 149s | 1s | 5s |

attempt 全体: r6 p50=130s p90=536s max=808s / r7 p50=22s p90=180s max=186s。

**読み方**: r6 の遅延は modal/quit-block 環境の症状であり、r7 の数値が健全時 baseline に近い。ただし r7 も launch 6s・attempt 22s はae-farm の worker 起動頻度を考えると高速とは言えないかはレビュー論点。

## 7. 未解決事項（explicit）

1. **AX 依存 scenario 未検証**: RC-S3（expected-modal press）/ S4（human-modal）/ S5（unknown-modal quarantine）/ S6（AX-invisible detection）/ plan-b-r2（panel identify/resize/capture）。attempt-7 の AX outage（~21:40 JST〜継続、flapping）で未実施。attempt-8 は gate で中断
2. **host AX/window-vending outage**: System Events がほぼ全 app で window を vend しない状態が 1 時間超継続。`System Events` 再起動でも回復せず。**製品の中核観測経路（AX）が host 制御不能な外部サービスに依存している**ことが露呈
3. **RC-S9**: TCC grant の revoke が public API で不可能 — 権限系 scenario の検証限界
4. **Windows lane**: 実機未検証（#483 CEPHtmlEngine crash 等）
5. **dispatcher real lane**: fake lane のみ検証済み
6. **console session での GUI press**: `MacGuiRecovery` が設計上 refuse — auto-safe 分類済み modal でも console session では dismiss できない。isolated session（ae-farm worker）でのみ実効
7. **AX-invisible dialog への press**: census 座標 press は未実装（untargeted-click risk で意図的に除外）
8. **#476**: S5 fixture は attempt-7 で修正済み（modal 発火確認）— 残課題は AX 復旧後の quarantine 分類検証のみ
9. **#483**: Windows CEPHtmlEngine crash（dialog が開かない）— 未修正

## 8. 設計上の懸念点（レビューアへの着眼点 — 事実の列挙、評価は委ねる）

以下は attempt 履歴から機械的に読み取れるパターンである。設計欠陥かどうかの判断はレビューアに委ねる。

1. **AX への単一依存**: supervision の window/要素観測は AX が中核。AX が host 全体で劣化した際、CGWindowList census は補助的証拠に留まり、分類・press・panel 特定の主要経路は全て機能不全になる。代替観測経路（CGWindowList+OCR、ScreenCaptureKit、process-level signal）の十分性は未検証
2. **異常対応が reactive**: 全ての modal/異常は「発生→検出→分類→（あれば）復旧」の事後対応。BirthPrefs modal のように launch を阻害する既知の再発パターンに対し、launch 前の予防（#477 sweep）のような proactive 経路は個別発見ごとに追加されてきた。異常クラスの網羅的予防モデルは存在しない
3. **host 状態の implicit shared state**: AE の `AppStates` registry、plist crash flags、posted-error queue、UXP plugin state 等、AE/Adobe 側が保持する状態が我々の制御外で modal を arm する。#466/#477/#481 は個別の state に対処したが、「host 状態 → modal arm」の一般モデルは未確立
4. **「環境」分類の反復**: run-1/run-2 で modal を environment-blocked と分類した判断は後に撤回された（製品対応が必要だった）。attempt-6 中断・attempt-8 の AX outage も同じ構造を持つ — 異常の発生源が host 環境でも、検出・分類・復旧・安全離脱の製品責務は変わらないはずだが、現行設計は環境異常に対する製品側の耐性（代替観測・縮退運転・正直な blocked 記録）を十分に持たない
5. **verification level の段差**: 「implemented」「automated test」「fake/mock only」「verified on real host」の区別は運用されているが、release 受入に必要な「実機での連続安定動作」の証拠は host 状態の不安定さ（modal storm、AX outage、disk pressure、foreign process churn）に繰り返し阻まれている。これは製品の実用性そのものへの疑問を投げかける
6. **fixture/環境への暗黙依存**: v26.5.3 fixture が AE 27 で conversion notice を発生させ quit をブロックした（#481）。fixture の version 整合は自明に思えたが、host 状態依存の modal 発生条件は fixture・install・prefs・前回終了状態の組合せで変わる — 再現条件の完全なモデル化は未達
7. **single-host 前提**: 全 real-host 検証が 1 台の macOS arm64 + AE 2027/2026 に集中。cold-start race（#485）や AX outage のような host 固有条件への脆弱性は、この環境でしか観測・検証できない

## 9. 資料 index

### 仕様・契約
- #337 program、#436 RC 受入、release PR #347
- `specs/release-acceptance/spec.md`、`specs/gui-supervision/spec.md`、`specs/execution-model/spec.md`、`specs/dialog-perception/`（#462）
- `docs/adr/`（0003-0005 supervision、0008 RC acceptance）
- `docs/gui-supervision-safety-gates.md`（#338）

### 証跡（全て release-0-7-0 に merge 済み）
- `docs/evidence/release-0-7-0-rc/`（run-1）、`-rc-r2/`（run-2）、`-rc-r3/`（attempt-3）、`-rc-r4/`（attempt-4）、`-rc-r5/`（attempt-5）、`-rc-r6/`（attempt-6 中断）、`-rc-r7/`（attempt-7）、`-rc-r8/`（attempt-8 gate 中断）、`-rc-s17/`（modal anomaly 実証）
- `docs/evidence/458-spawn-provenance/`、`docs/evidence/modal-rearm/`、`docs/evidence/dialog-perception/`
- `docs/evidence/477-launch-sweep/`、`docs/evidence/481-quit-modal/`

### Issue/PR（#337 配下、本 dossier 関連）
- 受入基盤: #431-#435（spec/ledger/budget/observability）
- 安全性・復旧: #338-#342、#450、#458、#466、#477
- modal/dialog: #451-#453、#462、#464、#481、#485
- RC 実行: #436（OPEN）、#443-#445、#465、#471-#473、#476、#483、#488（本 dossier）
- Plan B: #343-#346（OPEN — panel/IME/workspace/evidence 縦切り）

### 関連 repo
- `ido-bata/ae-test` #142/#143/#144/#145（consumer 側受入）
- `ido-bata/ae-devtools` #407/#423/#424/#425/#426（devtools 側）
- `ido-bata/ae-farm`（worker/queue — isolated session での GUI press 実効経路）

## 10. 再現・検証メモ

- RC harness は各 attempt の `docs/evidence/release-0-7-0-rc-rN/harness/` に保存（公開経路のみ使用、fake host 不使用）
- attempt-8 の worktree `ae-a8n.436-r8`（branch `436-r8`）と consumer install `/tmp/rc436r8-consumer` は AX scenario 再検証用に保全（/tmp は揮発）
- AX outage の判定 probe: `osascript -e 'tell application "System Events" to count windows of (first process whose name is "TextEdit")'` — `open -a TextEdit` 後に 0 が続く場合は劣化
- BirthPrefs modal の判定: `sample <ae-pid>` で `CEggApp::BirthPrefs → UI_MessageBox::RunModal`、または census window title
