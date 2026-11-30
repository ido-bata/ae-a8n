# windowOps per-op real-host PoC — 2026-12-01

`docs/gui-supervision-safety-gates.md` の window-ops class 判定(#358 の panel resize/restore と同じ vehicle)への入力証跡。`ae.windowOps()` gate (`src/windowops/gate.ts`) は fail-closed 継続 — 本 PoC は helper vehicle 直叩きで、API gate は反転していない。

## 結果(verify clone, AE 27.0, owned pid 2123)

| op | verdict | readback |
|---|---|---|
| move | performed | frame (40,69)→(80,99) 一致 |
| resize | performed | 1710×1073→1590×973 一致 |
| restore(幾何) | 部分的 | AE 側が最小サイズに clamp(1630×1013)。vehicle 失敗ではない |
| minimize | **failed: AX -25205** | AXLayoutArea/AXDialog subrole の主窓では `AXMiniaturized` が設定不可 |
| restore(min) | failed: AX -25205 | 同上 |
| maximize | performed | display frame 1710×1112 へ移動+リサイズ一致 |

## 判定材料としての意味

- **move/resize/maximize**: panel resize/restore で解除済みの direct-AX vehicle と同一機構で、main window class にも有効。auto-safe 相当の判定材料が揃った。
- **minimize/restore**: 主窓では AX -25205 で不能 — 「全 op を一括許可」はできず、class を op 別に分ける必要がある正直な発見。標準 AXWindow class(浮動 panel 等)での再検証が残る。
- **focus**: `NSRunningApplication.activate` を伴うため console session ではユーザの frontmost を奪う — isolated session 前提で未検証のままが正しい。
- identity guard(期待 frame/title/subrole の再検証)は stale frame で `not-found` を返すことを実測 — TOCTOU 防御は動作。

証跡: `run.json`。実施 script は `/tmp/winops-poc2.mjs`(一時的、repo 外)。
