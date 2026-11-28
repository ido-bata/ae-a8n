# #466 BirthPrefs クラッシュ修復モーダル再発火ループ — 調査・修正・実機検証

## 症状

modal でブロックされた AE 2027 ホストを force-terminate すると、次回 launch で
同じクラッシュ修復モーダル（「クラッシュ修復オプション…セーフモードで開始」）が
再武装され、block → terminate の無限サイクルになる。RC attempt-4 を実際に
ブロックした。

## 根本原因

`~/Library/Preferences/com.Adobe.After Effects.plist` の `AppStates`
（`dvacore::appstatemanager` が管理。AE 2026/2027 共通の unversioned domain
`com.Adobe.After Effects`）に、セッション GUID をキーとするレコードが残る。
各レコードは `ProcessID` / `AppState` / `SessionDuration` /
`OriginalMetadata`（JSON、`source.version` 入り）を持つ。

SIGKILL のような非クリーン終了では終了時の書き込みが走らず、stale レコードが
残る。次回 launch 時に AE が「前回セッションがクラッシュした」と判定し、
`CEggApp::BirthPrefs` → `UI_MessageBox::RunModal` のモーダルを出す。このモーダルは
AX から不可視で main thread を `RunModal` に park するため、launch readiness が
永久に成立せず、再 terminate → 再び stale レコード、のループになる。

実機での確認（2026-11-29、AE 2027.0.0.78）:

- c1〜c5 の 5 連続 launch がすべて同モーダルでブロック
  （`blocked-reference/` の census・sample・window capture 参照）。
- stale エントリ（pid 91544、AppState=3、64 秒で kill されたセッション）が
  残った状態で launch された pid 98013 がモーダルにブロックされることを確認。
- kill されたセッションの `AppStates` エントリを削除するとクリーンに起動し、
  その後 SIGKILL すると同じダイアログが再武装されることを往復で確認。

## 修正

`terminateSessionHost` が recorded host の消失を証明した後（already-gone /
terminated の両分岐）、macOS に限り dead session の `AppStates` エントリを除去する。

- `src/platform/darwin/app-state-registry.ts`（新規）:
  `defaults export` → `plutil -convert json` → pid（+ `major.minor`
  バージョン prefix）一致エントリを除去 → `plutil -convert xml1` →
  `defaults import`。plist の直接書き換えはしない（cfprefsd がキャッシュで
  上書きするため）。
- `src/api/terminate.ts`: scrub は best-effort。失敗は
  `app-state scrub failed: …` として evidence に残すだけで terminate は失敗に
  しない。バージョン prefix は recorded executable の bundle から解決し、
  読めなければ pid のみでマッチ（pid は殺したプロセス自身の識別子であり、
  これらのレコードを書くのは AE のみ）。
- `src/api/rebuild.ts`: 自然 crash でも同じ stale レコードが残り rebuild の
  relaunch がモーダルで止まり得るため、process-gone を再証明した後・
  relaunch 前に同じ scrub を実行（共有 helper
  `scrubRecordedHostAppStates`）。失敗は supervision evidence に残すだけで
  rebuild は失敗にしない。

## 実機検証（verified on real host）

検証前のリセット: modal ブロック中の pid 98013（provenance なし）を SIGKILL し、
新モジュール `scrubSessionAppStates` を直接呼んで pid 98013 / 91544 の
stale エントリを除去。`appstates-before-reset.txt` /
`appstates-after-verify.txt` 参照。AE 2026（pid 77513、他人のプロセス）の
エントリと `ForceQuitOccured=0` は保持。

その後 `cycle.mjs`（launch → force terminate）を 2 連続で実行:

| run | launch | terminate | scrub evidence |
| --- | --- | --- | --- |
| v1 | OK 48s（モーダルなし） | forced, pid 13306, proven | `removed stale app-state session record edbd3b02-…` |
| v2 | OK 57s（モーダルなし） | forced, pid 29627, proven | `removed stale app-state session record ee7f794b-…` |

各 terminate 後の `AppStates` には AE 2026 のエントリのみ残り、AE 2027 の
stale エントリはゼロ。修正前は同じ手順の 2 回目以降が必ずモーダルで
ブロックされていた（c1→c5 の実績）ので、再発火ループは断たれたと判断できる。

`results/v1.json` / `results/v2.json` に terminate report 全文、
`sessions/v1` / `sessions/v2` に launch provenance・supervision 記録、
`After_Effects_*.sample.txt` に terminate 前の process sample を収録。

## 既知のギャップ

`terminateSessionHost` / `rebuild` のどちらも通らない死に方（セッション外での
SIGKILL、supervision が process-gone を証明する前の launch 試行、修正適用前に
残った stale エントリ等）では scrub は走らず、stale エントリが残り得る。その
場合の次回 launch は引き続きモーダルでブロックされ得る。恒久的には launch 側で
の stale 検出・修復、または起動時の registry 清掃が別 ticket の候補。
