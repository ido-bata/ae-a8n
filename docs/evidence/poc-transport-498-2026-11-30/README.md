# PoC-D (#498) — transport 比較 実機証跡

日時: 2026-11-30 / host: macOS arm64 console session (uid 501) / AE 2027 = 27.0.0 (26.5.3 も導入済み)
probe: `scripts/poc-transport-498.mjs`（rtt / block / modal の3相。native-channel は ae-devtools NativeProbe lane の領分として本 PoC では対象外）

## 結論（Go / 条件付き）

- **D1 独立 liveness 信号**: in-AE dispatcher の heartbeat は main thread 占有中に stall して観測可能で、輻輳と死亡を区別する独立信号として機能する。**Go**。
- **D2 modal からの復帰**: 今回の host では modal 自動解除が未検証（下記「modal 相の限界」）。transport の欠陥ではなく dismissal 経路の問題。**Unverified — pivot 候補は AX press / 手動解除**。
- **D3 no-resend / UNKNOWN**: si・disp とも timeout は正直に失敗し、in-flight 中の後続 call は「never sent」で拒否される。**Go**。

推奨構成（spec §5 の two-writer モデルと整合）: supervision の観測信号は dispatcher heartbeat + WindowServer census を主、si call は execution 経路として併用。

## 計測値

### rtt（app.info × 23、warm 3 含む）

| transport | ok | p50 | 備考 |
| --- | --- | --- | --- |
| si (script-invocation / DoScriptFile) | 23/23 | 184 ms | osascript 起動コスト込み |
| disp (in-ae-dispatcher / native channel) | 23/23 | 313 ms | channel file 経由、やや遅いが安定 |

### block 相（8s busy-loop DoScriptFile で main thread 占有）

- **disp**: heartbeat `lastTick` が block 中 ~8.3s freeze → block 検出可能。block 中の call は 6670ms で成功（scheduleTask は modal/busy 中も tick を試行）、block 後 313ms に復帰。
- **si**: block 中の call は 30s deadline で timeout（正直な失敗）。後続 call は「previous script を待っている間に abandon、never sent」で拒否 — `block-si.json` 参照。**si は輻輳中に呼ぶと単に待たされるだけで、輻輳自体を検出する信号を持たない**（これが disp heartbeat を併用する理由）。
- 留意: block-si 実行時、heartbeat は block 前から ~182s stale で、実行後に AE 2027 process が消失した（crash report なし = 非 crash 終了。user による quit の可能性あり）。block 中の AE 主状態が完全に健全ではなかった可能性を割引いて読むこと。

### modal 相（alert() DoScriptFile、disp transport）

- modal 検出: WindowServer census の window 数増加で **549ms** に検出。
- modal 中の call: 30s timeout（DoScriptFile は modal の後ろに queue）。
- dismissal: `input-post to-pid <pid> key press return`（CGEventPostToPid）は **失敗**。session tap Return・session tap click（推定座標）も失敗。modal は 4 分以上残存。
- 後続 call: 「request already in flight」で拒否 — in-flight DoScriptFile の osascript が残るため。**再送しない設計が実機で確認できた**。
- この時点で AE の script engine は回復不能となり再 launch が必要だった。

## 副次的に確認した重要事実

1. **osascript を途中 kill すると AE の script engine が wedge する**。`src/driver/script-invocation.ts` の「deadline で待つのをやめるが osascript は残す」設計の根拠を実機で再現: kill 後の全 miscfile が `"1"` を返し script が一切走らず、quit も拒否。復旧は forced exit のみ（コードコメントの 26.5x89 観測と同一 signature）。
2. **強制終了後は「クラッシュ修復オプション」dialog が起動を block する**。SIGTERM でも内部 SIGABRT（DiagnosticReports の .ips で確認）→ 次回起動時に crash dialog。vmmap plugin load・project window・scriptable がすべて dialog 解除まで止まる（実測 ~7 分）。
3. **crash dialog は screenshot + OCR + session-tap click で解除可能**。`screencapture -R` → Vision OCR でボタン座標を求め → `input-post`/`input-mouse --tap session` で「続行」を押下し解除を確認。ただし座標推定の click は外れる（alert() dialog で失敗）。AX は `trusted=true` でも AE が AXWindows に無応答で使用不可。
4. **si transport も in-flight を直列化する**。timeout 後も osascript が生きている間、後続 call は送信自体を拒否（"never sent"）。resend safety は transport 共通で担保されている。

## 残課題 / Unverified

- modal からの自動復帰（D2）は host の dismissal 経路不足で未検証。alert() の OK ボタン座標は OCR で取れるはずで、次回は「screenshot→OCR→click」の手順で再試行する価値あり。もしくは #496/#497（非 AX 入力経路）の成果を待つ。
- block-si は host 不安定（起動 ~7 分、実行後 AE 消失）の中での計測。健全 host での再計測が望ましい。
- Windows lane は #500 で別管理。
