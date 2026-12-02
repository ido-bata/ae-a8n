# PoC-C-2 (#497) — 非テキスト UI・実 OS IME・Foreign Focus Yield 評価

日時: 2026-11-30 / host: macOS arm64 console session (uid 501)
方法: 既存証跡の評価（issue 指示「#371〜#376・#379 の既存証跡で判定可能な範囲を先に評価」）+ 本日の live 観測の突合。新規の破壊的実験は行わず。

## Tier 別判定

### Tier 1a — CEP composition protocol: **成立（verified on real host、既証）**

`docs/evidence/ime-realhost-2026-11-28/` W4/W5: CEP fixture の self-report（report.jsonl 30 records）と CDP 観測の二経路で compositionstart→update→conversion→commit の全 lifecycle を記録。`Input.*` CDP は観測のみで入力に未使用（spec §4.2 boundary 遵守）。DOM `<input>` は AX 非公開のため real click + CDP/fixture observation が必要 — #496 の modal 実験と同じ「census+OCR→click」経路が panel にも適用可能と確認。

### Tier 1b — 実 OS IME: **成立（verified on real host、既証）**

W2: Kotoeri 実入力ソースで `key press` keycode events が IME stack を通り `こんにちは`/`日本` の変換・確定を確認。`type`/`post-text` の unicode-string events は IME を bypass して literal 挿入（契約上 direct-entry であり IME 証拠にしない — spec §4.2 と整合）。

運用知見（既証）: `input-source select` 後は対象の text-input context を張り直さないと旧 source のまま — `ime-mode select` は focus re-verify/re-cycle が必須。

### Tier 2 — ScriptUI/native/custom 実入力: **成立（verified on real host、既証）**

ScriptUI edittext で session-tap key（`--delay-ms 60` 必須 — instant down/up は ~60–100% drop）により日本語 IME text が commit、`scriptuiReadback` で `committedValue` 照合。AXValue が live composition を運ぶ（AXSelectedText は -25212 unsupported）。

### 非テキスト UI（Timeline keyframe/indicator・scrub/drag）: **不明 — 未検証**

#379 は text 入力系のみ。keyframe/indicator の外形認識・drag の down/move/up 順序・意味状態 readback 対照は未実施。視覚アンカー（census+OCR）は今回 modal で有効性を確認したが、非テキスト要素の一意識別と drag 軌跡の oracle は別途 fixture/実験が必要 → **残課題として明示**。

## Foreign Focus Yield — spec §3.4 突合

| 要件 | 実装/証拠 | 判定 |
| --- | --- | --- |
| focus 割込みでの新規入力中断 | `src/input/focus.ts`: `readFocusHolder` + `focusHoldersMatch` で `focus-unproven`/`focus-lost` typed abort（posting 前と各 step で assert） | 実装あり・単体 test 済み |
| 自前押下キー/修飾/マウスの安全な解放 | `src/input/cleanup.ts`: PressedKeySet が逆順 release + heldModifiers sweep + shared-state restore を生成 | 実装あり |
| drag/IME 中断 cleanup | cleanup.ts の action plan は key/modifier 中心。drag（mouse down 状態）と IME composition 中断の専用経路は**未確認** | 一部不明 |
| `BLOCKED_FOREIGN_FOCUS` 型付き結果 | focus.ts の `focus-lost`/`focus-unproven` が typed code。`BLOCKED_FOREIGN_FOCUS` という名称ではないが等価の型付き拒否 | 命名差あり・機能は同等 |
| 無断の再前面化 0 回 | #379 W3 で to-pid の focus-gated 性を確認。session-tap は前面化を行わない | 遵守設計 |
| 途中入力を未実行扱いしない記録 | 部分入力は UNKNOWN/証跡として記録する契約（#496 の "PO" 件も同型） | 運用で確認 |

### 本日の live 補足観測（#496 実験由来）

user の app 切替（TextEdit→Finder）が type 途中に発生: 22 chars 中 "PO" のみ着地、残りは foreign app へ。**session-tap は screen-space 束縛であり、focus 移動後のイベントは新しい frontmost app に届く** — focus guard がなければ foreign への部分送出になる。`to-pid` は foreign app に絶対届かないが key window gating で非前面には届かない（#379 W3 と一致）。

## Go/No-Go/Pivot（plan §2）

- **Go**: Tier 1a/1b/2 は既証で成立。Foreign Focus Yield の中核機構（focus readback + typed abort + pressed-set cleanup）は実装済みで spec §3.4 と整合。
- **Unverified/残課題**: 非テキスト UI（drag/keyframe）のターゲット解決・実入力・事後 oracle — 別 fixture 実験が必要。drag/IME 中断時の cleanup 経路の網羅性。`to-pid` の AE panel への到達は未再検証（#379 時点で unverified のまま）。
- **Pivot 不要**: 既存証跡で大部分が判定可能だったため、新規 Pivot 先の実証は不要。ただし非テキスト UI は plan の「視覚構造アンカー＋入力方式の比較」候補を次段で検討。

## AC 対応

- Tier ごとの判定: 1a=成立、1b=成立、2=成立、非テキスト=不明（未証明と明記）
- clipboard/direct value を実 OS IME の PASS にしていない（#379 の境界遵守を確認）
- 観測不能な composition 内部（CEF DOM 内部等）は #379 でも未証明のまま明記
