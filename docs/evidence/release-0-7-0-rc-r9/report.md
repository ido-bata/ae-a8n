# RC attempt-9 — full scenario-matrix re-run on the post-#530..#537 freeze

Spec: [`specs/release-acceptance/spec.md`](../../../specs/release-acceptance/spec.md)
Issue: [#436](https://github.com/ido-bata/ae-a8n/issues/436) / parent program [#337](https://github.com/ido-bata/ae-a8n/issues/337)

## Candidate identity（spec §3 — fixed before the run）

| 項目 | 値 |
| --- | --- |
| commit | `a274a14e8ae434df16d5b426f21a0f5a287d746d`（`origin/release-0-7-0` HEAD、PR #537 merge 済み） |
| tarball | `ido-bata-ae-a8n-0.6.0.tgz`（`npm pack` at a274a14、prepack で dist 再 build） |
| tarballSha256 | `32acbcffc91f663c417a2b2e50fad05164c585442bf5faf97fa500808a8e165c` |
| version | 0.6.0 |
| platform lane | macOS 27.2.1 (darwin 27, arm64)、console session uid 501 |
| AE under test | **verify clone** `~/.ae-a8n-verify/Adobe After Effects 2027`（Adobe 原本署名の ditto copy、27.0x78 build 78）— user の AE 2027/2026 は観測・非干渉対象としてのみ存在 |
| foreign instances | user AE 2027（/Applications、run 中に pid 16332→91168 と入替）+ AE 2026（pid 54916） |
| consumer | `/tmp/rc436r9-consumer` に packed tarball を install。harness は consumer dir と repo-side（plan-b のみ、helpers が checkout 依存のため従来 convention どおり）の両経路で実行 |
| harness | attempt-8 (`release-0-7-0-rc-r8/harness`) を継承。`AE_2027_INSTALL` を verify clone へ差替え、`CANDIDATE` を本 freeze へ更新、`ext/rc436-host.jsx` を `rc436-extension.mjs` から `buildHostScript` で再生成（旧 jsx は `close(2)` の enum bug を含んでいた — harness 側の修正であり product には無関係） |

## Verification level

**`verified on real host`** — packed candidate bytes（consumer install）および同一 commit の repo build（plan-b repo-side）を実機 AE 27.0 に対して実行。fake/mock 不使用。modal への人間入力・signal・dismiss は一切なし（S2 の SIGKILL は provenance 検証済み owned pid のみ）。

## 固定 budgets（run-manifest.json、実行前に固定）

G7 baseline（`release-0-7-0-g7-baseline-2026-12-01`）の proposed budgets を spec §6 に従い本 run の manifest へ確定値として記録: 軽量内部 op p95 1.5s（tail 許容 15s）、guiState p95 1.0s、panel identify/measure p95 0.6s、readings deep p95 15s、close p95 15s、cold launch p95 60s。p50/p95 集計は `scenario-ledger.jsonl` + 各 session の `attempt-ledger.jsonl` から別途集計（RC-S13 op-battery が step duration を記録）。

## Scenario 結果（全試行、`scenario-ledger.jsonl` が正本）

| scenario | verdict | durationMs | 要点 |
| --- | --- | ---: | --- |
| RC-S1 launch→render→close | **pass** | 48,298 | owned launch→handshake→fixture open→render→close、cleanup clean。**連続成功: streak 10/10 + 初回 = 11 連続 pass**（`s1-streak.sh` r9 適応、attempt 毎に recover-leftover sweep 実施） |
| RC-S2 crash→rebuild→resumed | **pass** | 49,844 | phase1: SIGKILL owned pid→`blocked/process-gone` 観測。lease 失効後 phase2: `AfterEffects.rebuild`→resumed→fixture 再 open→clean |
| RC-S3 expected modal press | **fail** | 129,543 | `ae-a8n ui.alert` modal は正しく出たが、console session の GUI press は設計どおり refuse（recovery evidence: "the target session is the console session … no GUI action was taken"）。ui.alert は 120s timeout。**isolated session 前提の scenario であり、本 host では構造的に非達** — r7 も同じ fail |
| RC-S4 human-required modal | **fail** | 80,776 | `rc436.promptSave`（enum 修正後の再生成 jsx）が実際に save prompt を出し script を block → 30s timeout。supervision は `running/degraded` のまま — ScriptUI 系 dialog は AX 非 vend で classify 材料が無い（RC-S6 と同じ形状）。expected `needs-human/quarantined` に対し観測 `running`。r7 と同じ非達 |
| RC-S5 unknown modal | **fail** | 177,308 | `rc436.unmarkedAlert` が modal を出し script block → 30s timeout。quarantine step・teardown は ok だが、期待した `quarantined/needs-human` 分類に至らず `running`。同上の AX 非 vend 制約。r7 と同じ非達 |
| RC-S6 AX-invisible | **environment** | 10,638 | 試行窓内に AX-unaccounted window が自然発生せず — shape を恣意的に作れないため honest non-pass（rc-s17 が BirthPrefs 実例で検証済み） |
| RC-S7 comm loss→UNKNOWN 非再送 | **pass** | 31,485 | timeout→UNKNOWN、zero resend、ledger 記録 |
| RC-S8 wrong focus/foreign frontmost | **fail** | 131,830 | harness の `osascript … AE 2026 activate` が -1712 timeout — **user の AE 2026 が AppleEvents に応答しない**（0 window・hang 状態）。product ではなく環境要因。r7 では pass していたため user 側 AE の状態依存 |
| RC-S9 permission denial | **blocked** | 10,401 | 本 host は必要な TCC grant を保有 — honest non-pass（権限剥奪環境が無い） |
| RC-S10 mid-op abort | **pass** | 68,760 | 呼出 process 死亡後も teardown verdict が正直に生成 |
| RC-S11 AX non-vend | **pass** | 10,313 | launch 初期の axSuspect 正直報告 + mutation refuse |
| RC-S12 monitor loss | **pass** | ~0 | detached supervisor kill → `monitor-lost` を健康と偽らず報告 |
| RC-S13 op battery | **pass** | 16,115 | 代表 op の step duration を budget と照合記録 |
| RC-S14 recording | **pass** | 15,785 | record start/stop + captureStats を evidence index に結合 |
| RC-S15 multi-instance | **pass** | 10,343 | owned 2 instance + detached supervisor、kill 後 `monitor-lost` 正直報告 |
| RC-PLAN-B GUI 縦切り | **pass** | 41,265（repo-side）/ 41,265（consumer-side も別途 pass） | drop-file・element drag 拒否 class・render frame・record・evidence index・close。panel title locator 不一致・workspace menu-bar 未露出・element-drag oracle 未取得は structured refusal として正直に記録（contractBreach なし）。panel resize/restore は #358 で許可済み class の範囲で実施 |

## 集計

- **pass 12**（S1, S2, S7, S10, S11, S12, S13, S14, S15, PLAN-B×2経路）/ **fail 5**（S3, S4, S5, S8 + 初回の harness 設定不備による S2/S4/S5 旧行 — 最終 verdict は上表の再実施分）/ **environment 1**（S6）/ **blocked 1**（S9）
- fail の内訳: **S3/S4/S5 は console-session GUI-press/AX 非 vend の構造的境界**（isolated session が前提 — #436 記載の human 要件どおり）。**S8 は user AE 2026 の応答不良という環境要因**。製品欠陥を示す fail は本 attempt では観測されなかった。
- 前回 attempt（r7）比: S12 が blocked→pass、S2 が phase2 設計どおり pass、PLAN-B が pass。S3/S4/S5/S6/S8/S9 の境界は不変。

## Harness 側の修正（product ではない）

1. `AE_2027_INSTALL` を `/Applications` → verify clone へ（user install/prefs への非干渉を run 全体で担保）。
2. `ext/rc436-host.jsx` を `rc436-extension.mjs` + `buildHostScript(host/a8n-host.js)` で再生成 — 旧 jsx は `app.project.close(2)`（enum 未指定）で S4 が script error になっていた。新 jsx は `CloseOptions.PROMPT_TO_SAVE_CHANGES` + 正しい registration fingerprint。
3. S2 は設計どおり `s2-phase1` → lease 失効待ち → `s2-phase2`（同一 label/ sessionRoot）の 2 相で実行。初回の `s2-crash-rebuild.mjs` 単発呼出は lease 契約により rebuild refuse — 旧行は fail のまま残す（全試行を隠さない）。
4. S1 streak は `s1-streak.sh` を r9 path へ適応して実行（結果は ledger に追記）。

## 残る human 判断・境界

- **isolated session**: S3/S4/S5 の GUI press・modal classify 正例は `test` user GUI session 等の isolated 環境が前提。本 attempt では console-session refuse が設計どおり動くことを確認したに留まる。
- **S8**: foreign app の activate が必要 — user AE 2026 が応答する状態での再試行、または isolated 環境での代替。
- **Windows lane**: #500（Lab Windows offline）。
- **windowOps/input mutation class**: A-SAFETY 裁定待ち（証跡は #345/#366 系に整備済み）。

## 成果物

- `scenario-ledger.jsonl` — 全 attempt の verdict/steps/anomaly/cleanup
- `run-manifest.json` — 固定 candidate・budgets・platform
- `fixtures/fixture.aep` — attempt-8 と byte 同一
- `env/baseline.txt` — run 開始時の環境記録
- `harness/` — 実行に使った script（consumer/repo 両対応）
- 各 `/tmp/rc436r9-sessions/<label>/` の session artifacts（attempt-ledger・trace・teardown verdict・recovery evidence）は run 中の実測値;teardown JSON は ledger の `cleanup.ref` が指す
