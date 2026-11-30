# PoC-A (#494) — 観測軸比較 実機証跡

日時: 2026-11-30 / host: macOS arm64 console session (uid 501) / AE 2026 = 26.5.3（pid 82124、user 起動の live instance — 非破壊観測のみ）
probe: `scripts/poc-observation-494.mjs`（snapshot 相、passes×axes×targets）+ 手動 AX probe（`ax-manual-probes.txt`）
raw data: `poc-a-run1.json`（OCR 障害あり初回）、`poc-a-run2.json`（修正版 3 pass）

## 結論（Go / 条件付き — Pivot 要検討）

**観測軸の識別は可能で、正負対照は成立した。ただし AX window 軸は本 host で系統的に不通であり、「現行 helper が安定」は AX 単独では成立しない。** census + capture(+OCR) + ps の組合せが実用経路。AX を補助信号（dialog/UI element 検出）に限定する構成を支持する。plan §2 の Pivot 候補「census＋process 診断」「ScreenCaptureKit/capture 経路」を実測で裏付けた。

## 計測結果（run2、3 pass × ~28s 間隔）

### 軸別の可用性

| 軸 | 結果 | レイテンシ | 判定 |
| --- | --- | --- | --- |
| census（CGWindowList） | 全 pass で安定。windowTotal 124–137、owner/pid/bounds/name を返す | ~100–300ms | **主経路として安定** |
| ps | 全 target で生存確認 | <10ms | 安定（baseline） |
| capture（screencapture -x） | 全 pass 成功、~8.5MB png | ~160–700ms | 安定 |
| capture+OCR（tesseract jpn+eng psm3） | 全 pass で文字抽出成功（849–3566 chars） | OCR 0.5–4.8s | 安定だが重量級。監視 tick には不適、証拠取得用 |
| ax-raw（AXUIElement AXWindows） | **ほぼ全 app で 0**。MenuBarAgent=6–7、Finder=1–2、herdr-ui/WizTreeMac=一部のみ | ~30–400ms | **系統的に不通** |
| ax-osa（System Events count windows） | ax-raw と同じ 0 応答。Automation grant あり（-1743 なし） | ~100–350ms | 同上 |

### 対照の判定（issue 要求の正負対照）

- **Finder（pid 804、marker dir を open）**: census=9窓（named=2）に対し axRaw=1–2、axOsa=0–1 → AX は部分的にしか見えない。**census が真値、AX は過小**。
- **TextEdit marker（pid 60054、`marker-poc494.txt` 表示中）**: census=6窓に対し AXWindows=0、System Events windows=0、AXChildren は AXMenuBar のみ → **AX 完全不可視**。capture+OCR が唯一の内容確認経路。
- **AE 2026（pid 82124、project 窓あり）**: census=8窓・project 名あり。axRaw は run1=0 → run2=2 に変動（**約1時間で flap を実測**）、axOsa=0 一定 → #304/#321/#322 の「AX 不安定・不完全」を live instance で再現。
- **MenuBarAgent（pid 775）**: census=6–7、axRaw=axOsa=6–7 で完全一致 → AX が機能する app も存在（agent 系）。

## 重要な副次発見

1. **AX window 軸の障害は AE 固有ではなく系統的**。Vivaldi/Ghostty/Muse/RunCat/UniClipboard/AltTab/TextEdit/AE すべてが AXWindows=0・AXChildren=AXMenuBar のみを返した（`ax-manual-probes.txt`）。System Events 経由でも同じ 0 → クライアント側の権限問題ではなく、app 側 AX server が window を vend していない状態。macOS 26.x での AX 提供条件の変化か、ホスト固有の AX 基盤障害の可能性。**「署名差だけで TCC 原因を断定しない」に従い、TCC/署名起因とは断定しない**。
2. **AXManualAccessibility 強制指定は不可**（AXUIElementSetAttributeValue = -25205 unsupported）。TextEdit を activate しても vend されず。
3. **tesseract/leptonica は `/tmp` symlink 経由のパスで画像を開けない**（"failed to open locally with tail"）。`/private/tmp` realpath で回避 — repo の OcrRunner 利用時も同様の注意が必要（docs/evidence として記録）。
4. **capture+OCR は日本語 dialog の読み取りに実用的**（crash dialog「クラッシュ修復オプション」を OCR で全文取得 → 座標特定 → session-tap click で解除、#498 セッションで実証）。
5. census の window `name` は Screen Recording 権限保持プロセスからは取得可能（project 名・doc 名が見えた）。権限なしでは name が空になる既知制約と整合。

## Go/No-Go/Pivot 判定（plan §2 対応）

- **Go（条件付き）**: 対照により「census が窓の存在・帰属・幾何の主信号、capture+OCR が内容確認の予備信号、AX は dialog/UI-element 検出の補助信号（不通時は単に使えない）」という経路選択が安全に可能。AX 不通を「対象がいない」と誤読しない設計（census との reconcile）が必須 — 現行 `assessGuiObservation` の census 照合と整合。
- **Pivot 補強**: 「census＋process 診断」は本実測で主経路として確立。「ScreenCaptureKit window/display 経路」は screencapture+tesseract で代替実証済み（SCK への置換は不要かも）。AX 単独依存の排除は dossier §8-1 の懸念を裏付ける。
- **残る不明点**: AX 系統障害の原因（macOS 26 の仕様変更か host 固有障害か）は未特定 — 別 macOS 環境での対照が必要。Modal 対照は今回は crash dialog（#498 で取得済み）を流用。

## 残課題

- AE 2027 側での同計測（今回は AE 2026 のみ。2027 は前セッションで強制終了/再起動を繰り返したため未計測）
- AX 系統障害が回復するかの経過観察（再計測で flap/復旧を記録する価値あり）
