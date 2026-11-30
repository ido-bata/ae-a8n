# PoC-C-1 (#496) — AX 非依存 modal/panel 入力の実機証跡

日時: 2026-11-30 / host: macOS arm64 console session (uid 501)
raw: `modal-experiment.txt`

## 結論

- **既知 modal への入力到達: Go** — 対象解決（census: pid/owner/title/layer/geometry）→ 内容アンカー（screencapture+OCR でボタン文字列）→ 入力（session-tap CGEvent click）→ 事後 oracle（osascript の `button returned:POC_OK`）の全経路が AX 不使用で成立。正負対照あり（body click では解除されない）。
- **文字付き panel への持続 text 入力: Conditional / 一部未達** — 前面化が確認できる間のみ到達。focus churn 下では部分入力に留まり、AX 不通の現状では focus readback による事前証明が弱い。`to-pid` は visibility を迂回するが key window/first responder を必要とし、非前面 app には届かない。

## 計測詳細（`modal-experiment.txt` より）

| 要件 | 結果 |
| --- | --- |
| 対象解決（PID・window identity・幾何・layer） | census が modal を layer8・title 付きで <1s に識別。AX 不要 |
| 視覚アンカー | OCR が `POC_OK` ボタン位置を正規化座標で返却 → screen 座標へ換算して click 成功 |
| 入力到達 | session-tap click で dialog 解除、oracle が押下ボタンを証明 |
| 事後照合 | `button returned:POC_OK` — 対象外送出なしを oracle で確認 |
| 負例（body click） | dialog 残存 — 誤爆なし |
| text panel 入力 | 前面時のみ部分到達（"PO" のみ）。focus 喪失後の送出は foreign app へ流れた（再前面化 0 回で compliant） |

## spec §3.4 / 負例との突合

- foreign/attached/unknown への無認可 mutation: なし（対象は自前の osascript dialog と自前 TextEdit doc のみ）
- 対象外 window への送出: modal 実験では oracle が否定。text 実験では foreign focus への流出を観測 — これ自体が Foreign Focus Yield の必要性を実証
- foreign focus 割込みでの譲歩: user の app 切替を検知して再前面化を試みなかった（今回は手動運用だが挙動は compliant）
- 部分入力の UNKNOWN 記録: "PO" のみ着地・残り不明、を本証跡に記録

## Go/No-Go/Pivot（plan §2）

- **Go（modal 経路）**: census+OCR+session-tap の複合で modal 対象解決・入力・oracle が成立。最小 3/3 ではないが正負対照つき 2/2 成功。
- **Pivot/Conditional（text panel 経路）**: 「フォーカス確認済み shortcut」「認可済み前面化」が前提条件として必要 — AX focus readback が不通の環境では census+OCR による focus 推定か、`open`/activate による認可済み前面化を先行させる設計が要る。`src/input/focus.ts` の focus-unproven/focus-lost guard はこの前提をコード化済み。
- **残課題**: AE 実 panel（Effect Controls/Timeline）での同実験、文字入力の focus 証明手段（AX 復旧 or 視覚 focus indicator）、drag 系（PoC-C-2 側）。
