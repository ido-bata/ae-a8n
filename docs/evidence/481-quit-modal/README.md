# #481 quit ブロック modal の実測記録

`ae.close({ unsavedChanges: "discard" })` が `app.quit` 投稿後に
`EXIT_TIMEOUT_MS` (120s) を超えて AE が残留する問題の real-host 診断記録。
対象 host: After Effects 2027 (27.0x78, macOS, Apple Silicon)。

## 結論: ブロッカーは「プロジェクト変換通知」ダイアログ

attempt-6 ledger の `「警告」` window signature は、AX では title /
button name が欠落 (`missing value`) するこのダイアログを指していた。
WindowServer census + 単一 window capture + OCR で内容を確定:

> After Effects: このプロジェクトはバージョン 26.5.3 (Apple Arm 64)
> から変換する必要があります。元のファイルは変更されません。

- fixture (`fixtures/fixture.aep`, v26.5.3 format) を AE 27 で開くと
  open 直後〜数秒で出現し、**セッション中ずっと残り quit もブロックする**。
- ボタンは OK 1つのみ (情報通知。「元のファイルは変更されません」と明記)。
- posted-error queue 仮説は棄却: catch 済み host error は quit を阻害せず、
  クリーンな run は 5〜22s で終了する (`loop-repro-errors.sh` の ERRORS=1
  variant でも再現するため error 蓄積ではない)。

## 観測上の注意 (2つの不安定さ)

1. **AX 可視性が run ごとに揺れる**。AX tree にダイアログが出る run
   (`loop2-a02/gui-03.json`: `buttons:["missing value"]`, texts に変換文)
   と、AX が window を一切 vend しない run (`probe2`, `verify1`:
   `windows:[]`, `axSuspect:true`, census には 8 window) がある。
   AX 不可視時は press 経路が物理的に到達できない。
2. **console session では GUI recovery が設計上 refuse する**
   (`MacGuiRecovery` の console-session guard)。console 上の検証では
   recovery attempt は `refused` で終わり、press は起きない。
   isolated session (ae-farm worker 相当) では measured class の press が
   有効になる。

## 修正内容 (この directory の証拠に基づく)

- `src/platform/dialog-taxonomy.ts`: `after-effects-project-conversion-notice`
  を `auto-safe` class として登録 (text 2句 + button 1個の shape のみ。
  AX 無名 button のため `axUnlabeledSoleButton` で `"missing value"` title
  の press を許可 — module-load invariant で auto-safe + real-host を強制)。
- `src/driver/recovery.ts`: class 由来の `extraPressTitles` を press 候補に
  追加 (標準 endings が先、`"missing value"` は最後)。
- `src/driver/driver.ts`: `transport.close()` が `HostQuitTimeoutError` を
  投げた時、measured recovery を 1 回だけ試し (`session.recover` trace +
  evidence 記録)、dismiss された場合のみ `hostState()==="gone"` を
  `recoveryGraceMs` まで待つ。未解決なら従来通り timeout を投げる。
- `src/api/index.ts` + `script-invocation.ts`: `HostQuitTimeoutError` に
  `quitObservation` を持たせ、close 失敗時に `guiStateReport(readings:true)`
  を 60s budget で採取して `<artifacts>/quit-blocker-gui-state.json` +
  `quit-blocker-readings/` に保存 (実 timeout で発火確認済み:
  `/tmp/a8n481-probe2`, `/tmp/a8n481-verify1` の artifacts)。

## 検証レベル (honest)

- **automated test**: taxonomy 分類・shape 不一致の拒否・quit-timeout →
  recovery → quit 完了/拒否の driver test (`test/dialog-taxonomy.test.ts`,
  `test/recovery.test.ts`, `test/driver.test.ts`, `test/api.test.ts`)。
- **verified on real host (部分)**: 再現 3 回 (`probe2`, `loop2-a02`,
  `verify1`) でブロッカー同定と bounded failure + quitObservation 採取を確認。
  verify1 では console-session guard により press は refuse (設計通り)。
  **AX press が実ダイアログを dismiss する end-to-end は未検証** —
  isolated session での確認が残る (本 host は console session のみ)。
- 環境注意: この host では `tesseract <file>` が全 file で fopen 失敗する
  (stdin 経由は可)。OCR readings は `unreadable` に正直に退化する。

## harness

- `harness/repro-quit-modal.mjs <label>`: launch → open fixture → ops →
  `close(discard)`、close 待ちの間 `guiState({readings:true})` を poll。
- `harness/loop-repro.sh` / `loop-repro-errors.sh`: 繰り返し再現。
- `harness/observe-stalled.mjs`: stall した AE に対する事後観測
  (`guiStateReport` direct、script invoke 不要)。
- `captures/<label>/`: 各 run の guiState JSON / census capture / OCR。
