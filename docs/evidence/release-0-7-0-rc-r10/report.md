# RC attempt-10 — full scenario-matrix re-run on the post-#539 freeze

Spec: [`specs/release-acceptance/spec.md`](../../../specs/release-acceptance/spec.md)
Issue: [#436](https://github.com/ido-bata/ae-a8n/issues/436) / parent program [#337](https://github.com/ido-bata/ae-a8n/issues/337)

## Candidate identity（spec §3 — fixed before the run）

| 項目 | 値 |
| --- | --- |
| commit | `b23f5c72db93fd0f15e7ad152bf9ff909c4f7000`（`origin/release-0-7-0` HEAD、PR #539 merge 済み） |
| tarball | `ido-bata-ae-a8n-0.6.0.tgz`（`npm pack` at b23f5c7、prepack で dist 再 build） |
| tarballSha256 | `fdc172a8ca7ea472779c21ed0db3c8f5d12ba884c26fbc17ee687e9f92b2e41a` |
| version | 0.6.0 |
| platform lane | macOS 27.2.1 (darwin 27, arm64)、console session uid 501 |
| AE under test | **verify clone** `~/.ae-a8n-verify/Adobe After Effects 2027`（27.0x78 build 78）— user の AE 2027/2026 は観測・非干渉対象 |
| foreign instances | run 中に user AE 2027（pid 97706→37045 と入替）+ AE 2026（pid 57740→1635→終了）が出入り。S12 は AE 2026 不在で 2 回 blocked（正直記録） |
| consumer | `/tmp/rc440-consumer` に packed tarball を install。`ext/rc436-host.jsx` は `rc436-extension.mjs` + `buildHostScript(host/a8n-host.js)` を **b23f5c7 の src から再生成**（attempt-9 で報告した `close(2)` enum bug と `w.okButton()` 未配線の旧 jsx は使わない） |
| harness | attempt-9 (`release-0-7-0-rc-r9/harness`) を継承し `/tmp/rc440-*` path へ適応。stale な r8 absolute path（fixture/s10 RC_DIR）は r10 正本へ修正。`s1-streak.sh` を r10 path/label へ更新 |

## 本 attempt の目的

attempt-9 で S3/S4/S5 を fail させた **supervision AX listing defect（PR #539 修正済み）** の実機再検証を含む全 matrix 再実施。freeze 差分は #539（supervision probe が pid-accurate `window-ops state --deep` で window を列挙）のみ。

## Verification level

**`verified on real host`** — packed candidate bytes（consumer install）を実機 AE 27.0 に対して実行。fake/mock 不使用。modal への人間入力・signal・dismiss は一切なし（S2 の SIGKILL は provenance 検証済み owned pid のみ、S10 の child kill も同様）。

## 実行中のインシデントと対処（全て ledger に記録）

1. **RC-S2 rebuild が crash-repair modal で readiness timeout（fail）**: phase1 の SIGKILL が `~/Library/Preferences/Adobe/After Effects/27.0` の `CrashOccurred` を `1` にした。rebuild は AppStates session record を scrub したが `CrashOccurred` defaults key は未処理 → 新規 launch が crash dialog で block（AX-invisible window 1 枚）。詳細は #510 comment。
2. **残存 blocked instance が後続 launch を全て不能にした**: modal-blocked の verify-clone AE（pid 19711）が残る限り、同一 installDir の launch は process provenance を証明できず "no After Effects process could be proven" — **RC-S3 がこれで fail**。runner を停止し、`recover-leftover.mjs`（public terminate path、forced）で 19711 を terminate、`defaults delete ... CrashOccurred` で flag を除去（test 前の状態へ復元）してから残 scenario を再開。
3. **中断した RC-S4 attempt は `blocked/operator-abort` として ledger-note で記録**（scenario verdict ではないことを notes に明記）。その後 S4 を再実行し通常の scenario attempt として fail を記録。

## 固定 budgets（run-manifest.json、実行前に固定）

attempt-9 と同一: 軽量内部 op p95 1.5s、guiState p95 1.0s、panel identify/measure p95 0.6s、readings deep p95 15s、close p95 15s、cold launch p95 60s。

## Scenario 結果（全試行、`scenario-ledger.jsonl` が正本）

| scenario | verdict | durationMs | 要点 |
| --- | --- | --- | ---: |
| RC-S1 launch→render→close | **pass** | 33,208 + 9,488–12,460 ×9 | **streak 10/10 連続 pass**（`s1-streak.sh`、各 attempt 後に recover-leftover sweep） |
| RC-S2 crash→rebuild→resumed | **fail** | 381,157 | phase1: SIGKILL→`blocked/process-gone` 観測は pass。phase2 rebuild が crash-repair modal（`CrashOccurred`）で readiness timeout → typed `AfterEffectsError`、left running を正直報告。**新規の製品 gap**（#510 comment） |
| RC-S3 expected modal press | **fail** | 181,175 | S2 leftover による collateral: 同一 installDir の launch が provenance 不証明で失敗。product の modal-press 経路自体は未到達 |
| RC-S4 human-required modal | **blocked** + **fail** | — / 98,745 | aborted attempt は operator-abort として記録。再実行: `rc436.promptSave` が save prompt を出し script block → 30s timeout。supervision は `running/degraded` のまま — modal-blocked 中の AX unserviceable で classify 材料なし（r9 と同じ壁） |
| RC-S5 unknown modal | **fail** | 174,632 | `rc436.unmarkedAlert` が modal を出し script block（fixture は正常発火 — #476 の fixture bug は解消済み）。期待 `quarantined/needs-human` に対し観測 `running`。同上の AX unserviceable 制約 |
| RC-S6 AX-invisible | **environment** | 14,660 | 試行窓内に shape が自然発生せず — honest non-pass（rc-s17 が実例検証済み） |
| RC-S7 comm loss→UNKNOWN 非再送 | **pass** | 38,672 | timeout→後続 call 正常、trace に slowOp 1 行のみ（non-resend） |
| RC-S8 wrong focus/foreign frontmost | **pass** | 14,198 | foreign AE 2027 を activate（r9 の AE 2026 無応答は環境依存で解消）。owned session の guiState/panel identify は foreign window を帰属しない |
| RC-S9 permission denial | **blocked** | 14,633 | TCC grant 保有のため denial scenario は構造的に実行不能（r9 と同じ honest non-pass） |
| RC-S10 mid-op abort | **pass** | 68,951 | child SIGKILL mid-op → teardown verdict 正直生成、orphan は graceful terminate で回収 |
| RC-S11 AX non-vend | **pass** | 19,545 | launch 初期の axSuspect 正直報告 + mutation refuse |
| RC-S12 monitor loss | **blocked** ×2 | ~0 | foreign AE 2026 が run 中にユーザー側で終了 — census に対象なし。環境前提不在の honest non-pass（r9 は pass） |
| RC-S13 op battery | **pass** | 20,634 | version 114ms / comps 119ms / renderFrame 6.2s / close 1.1s 等、budget 照合記録 |
| RC-S14 recording | **pass** | 21,334 | record start/stop + mutate-while-recording 6.3s、evidence index 結合 |
| RC-S15 multi-instance | **pass** | 12,470 | owned 2 instance + detached supervisor、kill 後 `monitor-lost` 正直報告 |
| RC-PLAN-B GUI 縦切り | **pass** ×2経路 | 15,848 / 146,000 | repo-side + consumer-side 両方 pass |

## 集計

- **pass**: S1（10/10 streak）+ S7, S8, S10, S11, S13, S14, S15, PLAN-B×2 = 17 attempt rows / **fail**: S2, S3, S4, S5 = 4 / **environment**: S6 = 1 / **blocked**: S4-abort, S9, S12×2 = 4
- attempt-9（12 pass / 5 fail / 1 env / 1 blocked）比: **S8 が環境要因で回復**、**S2/S3/S12 が新たに非達**。S4/S5/S6/S9 の境界は不変。

## #539 修正の実機評価（本 attempt の主目的）

- **listing 経路は修正どおり機能**: S4 の supervision evidence に "AX listing included 3 window(s) the WindowServer attributes to other processes — the bundle-confused listing of #330; excluded as foreign" が出ており、probe が実 windows を pid 帰属付きで観測している（attempt-9 では常に 0 件→axSuspect だった）。
- **しかし modal-blocked 中の分類は依然非達**: ScriptUI/native の save prompt・unmarked alert は AE main thread を block し AX を unserviceable にする（#321 shape）。window-ops も AX 経由のため modal 中は応答できず、census-unaccounted window としても scenario budget 内に `needs-human`/`quarantined` へ到達しなかった。S3–S5 の console-session 前提制約に加え、**modal 中の AX 応答性そのものが残る壁**として記録する。
- 残る正例経路: isolated session（`test` user GUI login）での GUI-press 自律復旧、または AX 非依存の dialog 観測基盤（#462 spec）。

## 新規発見: crash flag が rebuild を阻害（#510 comment 済み）

SIGKILL→`CrashOccurred=1`→rebuild launch が crash-repair modal で block→残存 instance が後続 launch を全て不能にする連鎖を実機で確認。verify clone は prefs を version 共有するためユーザー AE にも波及し得る。`defaults delete` で復旧したが、製品の rebuild/terminate cleanup contract が `CrashOccurred` を扱うかは未決 — #510 の隔離 profile AC に関連論点として記録。

## Harness 側の修正（product ではない）

1. `CANDIDATE` を b23f5c7/fdc172a8 へ更新、`ext/rc436-host.jsx` を当該 commit の `buildHostScript` で再生成（8 methods、`CloseOptions.PROMPT_TO_SAVE_CHANGES` + 明示 OK button を含む）。
2. r8 由来の stale absolute path（fixture×3、s10 RC_DIR）を r10 正本へ修正。`s1-streak.sh` を rc440 path/label へ更新。
3. runner を 2 相に分割: part1（s1 streak→s2→s3→s4 開始）で crash-flag インシデント発生・対処後、part2（s4 再実行→s15→plan-b）を再開。中断 attempt は ledger-note で `blocked/operator-abort` 記録。

## 残る human 判断・境界

- **isolated session**: S3–S5 の modal 分類・GUI-press 正例は `test` user GUI session 前提（変わらず）。本 attempt で modal 中 AX unserviceable が追加の壁として実測された。
- **CrashOccurred handling**: 製品契約として扱うかの判断（#510）。
- **S6/S9/S12**: 環境前提（shape 不在 / TCC grant / foreign AE 不在）。
- **Windows lane**: #500（Lab Windows offline）。
- **windowOps/input mutation class**: A-SAFETY 裁定待ち（証跡整備済み）。
- **release→main**: explicit approval 境界（維持）。

## 成果物

- `scenario-ledger.jsonl` — 全 attempt の verdict/steps/anomaly/cleanup（aborted attempt・sweep 行を含む）
- `run-manifest.json` — 固定 candidate・budgets・platform
- `fixtures/fixture.aep` — attempt-8/9 と byte 同一（sha256 検証済み）
- `env/baseline.txt` — run 開始時の環境記録
- `harness/` — 実行に使った script（consumer/repo 両対応）
- `/tmp/rc440-run.log`, `/tmp/rc440-run2.log` — runner 出力（repo 外、要約は本書）
- 各 `/tmp/rc440-sessions/<label>/` の session artifacts（attempt-ledger・trace・teardown verdict・supervision.json・recovery evidence）は run 中の実測値
