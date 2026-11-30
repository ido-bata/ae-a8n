# PoC-E (#499) — dirty 終了循環と profile 管理境界

日時: 2026-11-30 / host: macOS arm64 console session (uid 501) / AE 2026=26.5.3, AE 2027=27.0.0
方法: コード精読 + 非破壊観測のみ（共有環境のため issue の制約に従い、認可済み起動終了・観測に限定。隔離環境での破壊的比較は test user に GUI session がなく実行不可）

## 結論

- **dirty 終了→起動循環を断つ方式: Go（既証 + 本日追証）** — #466/#477 が real host で end-to-end 検証済み（`docs/evidence/477-launch-sweep/`：SIGKILL→stale record→sweep で disarm、negative control で modal 再現）。本日の観測は同じ機構と整合。
- **profile 管理境界: 部分確定** — AE 所有領域と共有/認証領域の区別を列挙。version 横断の共有 domain（`com.Adobe.After Effects`）に AppStates が同居する点が境界設計上の要注意事項。
- **managed profile 復元比較・cfprefsd の live-app 書戻し: Unverified** — 本 host では隔離 GUI session が存在せず実行不可。issue の Pivot 先「専用ユーザー/remote host の比較」に該当。

## 本日の追加実測（#498 セッション由来）

1. **kill -9 → crash dialog → boot block の再現（2回）**: 強制終了のたびに次回起動で「クラッシュ修復オプション」modal が armed され、解除まで vmmap/plugin/project window/scriptable が全て停止（実測 ~7 分）。SIGTERM でさえ wedge 状態の instance では内部 SIGABRT（DiagnosticReports .ips 確認）→ 同じ dialog。#466 のモデル（dead session record → BirthPrefs modal）と完全一致。
2. **modal 解除は OCR+座標 click で可能**: screencapture→tesseract でボタン座標を特定し session-tap click で「続行」を押下・解除確認（#494 PoC の capture+OCR 軸がそのまま復旧経路として使える）。
3. **AppStates 現状**: `8574f7ee-…` 1件のみ残存するが ProcessID/OriginalMetadata を持たない旧 schema で、scrub（pid 一致）にも sweep（version prefix 一致）にも選択されない（`appstates-observation.json`）。この schema が BirthPrefs を arm し得るかは未検証 — **scrub/sweep の選択条件をすり抜ける残存パターンとして記録**。
4. **cfprefsd 書戻しの実測**（`cfprefsd-probe.txt`）: live app が保持しない domain への直接 plist 書込みは `defaults read` に反映された（clobber 再現せず）。危険なのは AE 実行中の domain 直接編集であり、export/import 経路の正当性は維持。実害ケースは範囲外として未検証。

## Profile 管理境界の整理（実パス列挙）

| 領域 | パス | 性質 |
| --- | --- | --- |
| version 別 prefs | `~/Library/Preferences/Adobe/After Effects/{26.0,26.5,27.0}/` | AE 年度別。環境設定.txt・workspace・`Scripts/Startup/`（a8n-dispatcher.jsx はここ）|
| 共有 prefs domain | `~/Library/Preferences/com.Adobe.After Effects*.plist` | **全 AE 年度で共有**。AppStates はここ — version prefix で選別する設計の理由 |
| CEP extensions | `~/Library/Application Support/Adobe/CEP/extensions/` | version 非依存。input-fixture 等はこちら |
| crash/sentry cache | `~/Library/Caches/Adobe/After Effects/{ver}/SentryIO-db` | version 別・再生成可 |
| Adobe 認証/ライセンス | `~/Library/Application Support/Adobe/{OOBE,Common,GUDE,UPI}`、CCX Process、`Adobe PCD` 等 | **AE スコープ外・変更禁止**（spec §6、issue 制約）|

## Go/No-Go/Pivot（plan §2 対応）

- **Go**: 循環断ち方式は #466+#477 で実証済み・本日も整合。製品組込み（terminate scrub + launch sweep）の正当性を確認。
- **Pivot/Unverified**: managed profile 復元の比較と cfprefsd live-app 書戻しは専用ユーザー/remote host が必要 — issue が挙げる Pivot 先そのもの。共有環境の継続条件は「非破壊観測 + 認可済み起動終了」に限定されることを確認。
- **新規の残課題候補**: ProcessID/OriginalMetadata を持たない AppStates schema が BirthPrefs を arm し得るか（arm するなら scrub/sweep の網羅 gap）。次回 AE 起動時の観測で確認可能。

## AC 対応

- 採否: 循環断ち=採用維持、profile 復元方式=本 host では判定保留（Pivot）
- 境界確定差分: 上表の通り version 別 prefs / 共有 domain / CEP / cache / 認証領域を区別。file hash ではなく実パス・所有者・参照関係で記述
- 関連 US/FR/AC: FR-03（dirty 終了の扱い）, FR-08（profile/状態管理）, §3.5（隔離境界）
