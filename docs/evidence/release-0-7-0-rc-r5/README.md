# release-0-7-0 RC — real-host acceptance evidence, run 5 / attempt-5 (#436)

Spec: [`specs/release-acceptance/spec.md`](../../../specs/release-acceptance/spec.md)
Run manifest: [`run-manifest.json`](run-manifest.json)
Scenario ledger: [`scenario-ledger.jsonl`](scenario-ledger.jsonl)（append-only、spec §5）
Per-session artifacts: [`sessions/`](sessions/)（trace / attempt-ledger / teardown / summary の写し）
Harness: [`harness/`](harness/)（run-4 harness を継承。public path のみ）
Metrics: [`acceptance-metrics.json`](acceptance-metrics.json)（`scripts/acceptance-metrics.js` 出力 → **deny**）
Environment notes: [`env/run-notes.md`](env/run-notes.md)、baseline: [`env/baseline.txt`](env/baseline.txt)

Prior runs: run-1 [`../release-0-7-0-rc/`](../release-0-7-0-rc/)、run-2 [`../release-0-7-0-rc-r2/`](../release-0-7-0-rc-r2/)、attempt-3 [`../release-0-7-0-rc-r3/`](../release-0-7-0-rc-r3/)、attempt-4 [`../release-0-7-0-rc-r4/`](../release-0-7-0-rc-r4/)、RC-S17 proof [`../release-0-7-0-rc-s17/`](../release-0-7-0-rc-s17/)。

## Candidate identity（spec §3 — 全 attempt で同一）

| 項目 | 値 |
| --- | --- |
| commit | `51ae4d3cba8f701a61535da41fd5aba93c4f7bf7`（`origin/release-0-7-0` HEAD at freeze = PR #469 merge） |
| tarball | `ido-bata-ae-a8n-0.6.0.tgz` |
| tarballSha256 | `580340ade7f195d5ffecf3939c7d733ff7da76f5b53e461a7ca990c04a43e5b4` |
| version | 0.6.0 |
| platform lane | macOS (darwin 27.2, arm64) |
| AE | After Effects 2027 `27.0x78` build 78 |
| fixture | `fixtures/fixture.aep` sha256 `84d5d911…96768c0`（run-1..4 と同一） |

Delta vs attempt-4: #462 dialog perception substrate、#463 evidence、#464 quit-timeout successor sweep + 120 s budget、#465 RC-S14 scope fix、#466/#469 AppStates scrub。

## 最終判定: **NOT-READY**

決定的な product defect **#471**（`session.close`/`app.quit` が project open 後に `ReferenceError: オブジェクトが無効です` で必ず失敗、4/4 S1 + S6/S8/S13/S14/PLAN-B で再現）により、clean owned close を要求する全 scenario が fail。`acceptance-metrics` verdict = **deny**（safety-residue ×3: s15-owned / s7-c / planb-b — いずれも事後に public terminate で census-verified 回収済みだが、scenario 時点の teardown verdict は residue）。

加えて **#472**（`check-dispatcher-acceptance` fake lane が attempt-4 では pass だったのに 2/2 fail — dispatcher heartbeat stale、要調査）。

## Scenario verdict table（spec §8）

凡例: ledger verdicts の集計。`pass`/`fail`/`blocked`/`indeterminate`。

| Scenario | ledger verdicts | 判定 | 備考 |
| --- | --- | --- | --- |
| RC-S1 | fail×4 | **fail** | streak=0。全 attempt が最終 `close` step で #471 ReferenceError。recover-leftover sweep は毎回 pass（forced terminate + census verified） |
| RC-S2 | pass×1, fail×3 | **fail** | r5-s2-d pass（SIGKILL→process-gone→rebuild→resumed；close は #471 で error だが中核 contract は成立）。他は monitor lease 残留 / BirthPrefs modal / rebuild ownership で環境 fail |
| RC-S3 | fail×1 | **fail** | launch readiness timeout（modal/slow-start 疑い） |
| RC-S4 | fail×1 | **fail** | 同上 |
| RC-S5 | fail×3 | **fail** | `unmarkedAlert` extension call が `関数w.okButtonは未定義です` で失敗 → unmarked modal 不発、supervision は running のまま。quarantine 未検証。teardown terminate が residue 判定（要 follow-up: fixture/extension 側か product 側か未切り分け） |
| RC-S6 | fail×1 | **fail** | AX-invisible shape は demand で fabricate 不可（honest non-pass）+ close #471 |
| RC-S7 | fail×3 | **fail** | slowOp timeout→UNKNOWN non-resend は動作（resend=false、follow-up 応答あり）したが close が 120 s quit-timeout（`"警告"`/`"名称未設定プロジェクト"` window 残留）— #464 の successor sweep でも解消せず |
| RC-S8 | fail×1 | **fail** | foreign window 観測までは動作、close #471 |
| RC-S9 | blocked×1 | **blocked** | TCC denial は public API では誘発不可（`tccutil` reset は破壊的）。spec §11 が許容する blocked |
| RC-S10 | pass×1 | **pass** | mid-op abort → honest outcome + teardown verdict + orphan cleanup |
| RC-S11 | pass×1 | **pass** | AX non-vend observe-only path、mutation refuse を確認 |
| RC-S12 | pass×3, indeterminate×3 | **indeterminate 混在** | monitor-lost は TTL 内に報告。indeterminate は supervisor heartbeat が fresh にならず喪失を試験できなかった row（正直な記録） |
| RC-S13 | fail×1 | **fail** | op battery 自体は budget 内だが close #471 で scenario fail。metrics 上 op 別 budget はほぼ pass/provisional |
| RC-S14 | fail×1 | **fail** | record.start `{kind:"display"}`+grant 動作、record.stop 正常 finalize。mutate-while-recording 46 s（provisional budget）。close #471 |
| RC-S15 | pass×1 | **pass** | multi-instance 非干渉を確認。ただし owned close が 120 s timeout（teardown residue→事後 terminate 回収）。ledger verdict は pass |
| RC-S16 | fail×1 | **fail** | consumer smoke = real-host pass（read-only attach）。`check-dispatcher-acceptance` fake lane fail×2 / real skipped → **#472** |
| RC-S17 | pass×17 | **pass** | 全 recover-leftover sweep + modal-recovery cycle が pass（detect→provenance→terminate→census-gone）。foreign AE 2026 pid は unclaimed として正しく refuse |
| RC-PLAN-B | fail×3 | **fail** | r5-planb-a: guiState unavailable + `"警告"` window + 旧 scope 文字列。r5-planb-b: harness 環境ミス（RC_DIR 未設定で fixture 不在、product 非該当）。r5-planb-c: record scope 修正は有効（start ok）だが **record.stop が無期限 hang**（event-loop-empty exit）— S14 では成功しており context-dependent、要 follow-up。GUI helper は consumer install では未 build |

## 数値サマリ

- scenario-ledger attempts: 53 rows（RC-S1..S17 + PLAN-B + S16 + S17 sweeps）
- acceptance-metrics: 357 attempts / 35 feature groups → **deny**（reasons: `safety-residue` ×3）
- S1 最長連続 pass streak: **0**（attempt-4 best was 3）

## Residual state

全 owned AE 2027 process は public `AfterEffects.terminate`（forced）で census-verified 回収。foreign AE 2026 は無変更で稼働継続。詳細は `env/run-notes.md`。
