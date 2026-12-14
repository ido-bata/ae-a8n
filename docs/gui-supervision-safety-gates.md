# GUI supervision 安全性ゲート監査（#338 / A-SAFETY）

- 親 program: [#337](https://github.com/ido-bata/ae-a8n/issues/337)（A-SAFETY = 本監査）
- 対象: #278 / #294 / #295 / #304 / #309 / #313 / #316 / #321 / #322 / #323 / #324 / #329 / #330 / #336
- 判定基準: open/closed ではなく **現行コード・merge 済み PR・実機証跡**。基準 revision は `release-0-7-0`（0.6.0 merge 済み + train 開設 commit `3eb643c`）。
- 位置づけ: Stage 0 の 3 チェックのうち「対象誤認 issue の特定」が本書。残り 2 点（ae-devtools#423 の生存判定、#339 A-BOOT の応答前監視 PoC）は本書の対象外であり、**本書の結論はこの 2 点を待たない**。

## 結論サマリ

- **誤対象への mutation 経路は現時点で確認されなかった。** macOS の press は census 帰属 `"owned"` + frame 一致 + lease 内再帰属を必須とし（#330/#332 修正済み）、Windows は auto-safe class がゼロで press 経路が事実上不活性。fail-closed（監視なし・`unavailable`）側に倒れる gap のみ残る。
- **新規の mutation 無効化 ticket は不要。** 安全性欠陥は全て既存 ticket が owner。
- **#329 は修正実装済み**（Windows app-chrome class の blocking 誤分類）。mutation ではなく誤報告方向の欠陥で、実機再検証のみ残る。
- **#336 は診断 gap** であり対象誤認・誤操作に直結しない。A0/A1 ブロッカーにしない。
- 残存 gap は「監視が存在しない/不完全」側（fail-closed）に集中: win32 dispatcher session、native-channel session（両 OS）、detached supervisor の win32、#329 の実機再検証。

## Issue 別 evidence / state / gate / owner

| Issue | 内容 | コード・PR 証跡 | 検証レベル | 分類 | 担当 |
| --- | --- | --- | --- | --- | --- |
| #278 | Epic: GUI supervision 基盤 | #280〜#316 系 PR が 0.6.0 で merge（release PR #320）。`src/supervision/`、`src/platform/*/gui-probe.ts`、`docs/sessions.md`、spec/ADR-0005 が正本 | automated test（fake host）中心。実機 matrix は #288 lane | epic tracking（委譲） | #278 |
| #294 | dispatcher/native-channel の pid/session attestation | PR #298/#300/#312 merge。`DispatcherTransport.#attestedHost()`（dispatcher-transport.ts:1312-1391）が provenance + heartbeat instance/nonce + OS census `sameProcess` + GUI session を再証明。`attributeAeByCensus`（supervision-session.ts:186-203）で一意 AE のみ帰属。launch.ts:553-612 で darwin dispatcher session に配線 | automated test + 実機観測（#294 本文の調査）。**残存 gap**: win32 dispatcher session と native-channel session（両 OS）は monitor 未配線 → `unavailable`（fail-closed）。native-channel の pid は plug-in 自己申告で census 未照合 | 部分検証済み・残 gap は fail-closed | #294（残 gap の受入条件を追記） |
| #295 | monitor の request-process 非依存化 | PR #299/#302 merge。`src/supervision/plan/detached.ts` + `supervisor-entry.ts`。observation-only・lease 重複防止・`unref` detached spawn。macOS のみ（win32 はコードコメントで deliberate follow-up と明記） | automated test（`test/supervision-detached.test.ts`）。実機での「親終了後も heartbeat 継続」は未確認 | 検証済み（契約）・実機継続性は未検証 | #295 |
| #304 | AX windows クラスに AE window が出ず常時 blocked | PR #307 merge。`UI elements` 配下の `AXLayoutArea`/`AXFloatingWindow` を window inventory に算入（gui-recovery.ts）。健全 AE が `running` に到達する経路を回復 | automated test + #288 実機スモークで発見・修正 | 検証済み（修正の実機再確認は #288 lane） | #304 |
| #309 | recovering 中の新規 blocking を再ブロックしない | PR #310 merge。`monitor.ts:354-369` で `recovering && !clear` かつ detail 変化時に `blocking-observed` を再 dispatch（flap 防止の detail 一致条件付き） | automated test（supervision.test.ts） | 検証済み | #309 |
| #313 | verified rebuild 後の transport 再 stage | PR #314 merge。`src/api/lifecycle/rebuild.ts` `restageSessionTransports`（:215-351）: dispatcher activation を provenance（pid 結合）経由で再配信、script-invocation は `not-required`、native-channel は session transport 非該当を明示、失敗は `failed`/`unproven` で正直に報告。UNKNOWN 非再送契約は不変 | automated test（session-rebuild.test.ts）。実機での dispatcher 再 activation 確認は #288 受入へ | 検証済み（契約）・実機は未検証 | #313 |
| #316 | Windows session への GuiProbe 統合（観測のみ） | PR #319 merge。`WindowsGuiProbe`（platform/windows/gui-probe.ts）を `SessionSupervision.#buildProbe`（supervision-session.ts:302-344）に接続。`expectedSessionId` + 呼出側 `verifyPid` で pid 再証明。capabilities は `platforms: ["darwin","win32"]`・`probe: "win32-uia"` を正直に報告。monitor/observation 経路に mutation 権限なし | automated test（supervision-windows.test.ts, windows-gui-probe.test.ts）。実機 Windows lane は #288 | 検証済み（契約）・実機未検証 | #316 |
| #321 | AE 2027 AX-invisible modal → false green | PR #325 merge。`axUnaccountedWindows`（gui-recovery.ts:309-311, 188）+ `UNACCOUNTED_CONFIRM_OBSERVATIONS=2`（gui-probe.ts:91, 285-312）で census on-screen window を 2 連続観測で blocking 化 | 実機発見（AE 2027 実測）+ 修正は automated test。修正後の実機再確認は未実施 | 修正実装済み・実機再検証は未確認 | #321 |
| #322 | 起動直後の過渡的 AX 空で blocked 張り付き | PR #326 merge。`AX_SUSPECT_STARTUP_GRACE_MS = 5min`（gui-probe.ts:110）+ `processAgeMs`（`ps -o etime=`）。猶予内は degraded evidence のみ、経過後・年齢不明は従来通り blocking window を合成（fail-closed） | 同上 | 同上 | #322 |
| #323 | win32: 第 2 AfterFX.exe で supervision が構造的に起動不能 | PR #328 merge。`#hostProcessesFrom`（script-invocation.ts:1433-1452）が `windowsSameInstall` で install path scope。`windowsProcesses` は全 AfterFX.exe を返すが in-scope 判定は install 単位。ownership evidence の誤帰属も install scope で解消 | 実機発見（device-windows、AE 2026+2027 同居）+ 修正は automated test | 修正実装済み・実機再検証は未確認 | #323 |
| #324 | win32: WindowsGuiProbe 30s timeout 超過 + TimeoutError 実測乖離 | PR #327 merge。observer は `done`/`censusComplete`/`uiaComplete`/`timedOut` を NDJSON で報告、probe 側 deadline（40s）で有限化、`windowsGuiHostState` は完了証明なしを `unknown` に倒す（gui-probe.ts:415-438） | 実機発見 + 修正は automated test | 同上 | #324 |
| #329 | win32: helper/invisible window が blocking 誤分類（DroverLord） | 修正実装済み。`isBlockingWindowsWindow`（gui-probe.ts）は `#32770` を先に判定し、計測済み app-chrome class（`DroverLord - Window Class`/`DroverLord - Frame Window` — AE 全 top-level window が名乗る class で、modal が owner を disable すると全 floating panel が disabled-owner signature を満たす）を blocking から除外。未計測 class は従来通り safe over-detection。Windows auto-safe class はゼロのため誤 press リスクはない | 実機発見（device-windows）+ 修正は automated test（probe.test.ts に #329 回帰 fixture）。実機再検証は未実施 | 修正実装済み・実機再検証は未確認 | #329 |
| #330 | macOS multi-install: AX window listing が bundle で混同 | PR #331 + #332/#333 merge。AX window ごとに WindowServer census で `owned`/`foreign`/`unmatched` 帰属（gui-recovery.ts:100-138, 302-348）。`isPidAttributedWindow` で blocking/mutation evidence から除外。press は `expected.censusAttribution === "owned"` + frame 必須、lease 内で再帰属、座標 fallback も同ゲート（gui-recovery.ts:1218-1358） | 実機発見（AE 2026+2027 同居、`unix id` 指定は動作確認済み）+ 修正は automated test | 修正実装済み・実機再検証は未確認 | #330 |
| #336 | diagnostics: CEPHtmlEngine crash report / CSXS ログ未収集 | **未修正**。`darwinDiagnosticSources`（session-diagnostics.ts:148-170）の `AE_PATH_PATTERN` は `after effects|afterfx|aerender` のみで `CEPHtmlEngine`・`~/Library/Logs/CSXS` を含まない | 実機観測（ty-plus E2E の wedge 事例） | 診断 gap（対象誤認に非直結） | #336 |
| #406 | AE が起動 phase で AXChildren/AXWindows/UI elements を vend しないことがある（AXFocusedWindow のみ到達可能） | 本 PR。`window-ops` helper の `state` が `focusedWindow`（AXFocusedWindow の属性一式）と `axTrusted`（AXIsProcessTrusted）を報告。`ae.windowOps(locator, { focusedOnly: true })` で AXFocusedWindow + CGWindowList census 照合による observe-only resolve を追加。mutation は focusedOnly 下で gate の如何に関わらず refuse。`axSuspectReason`（gui-recovery.ts）と panel/window-ops の not-found hint で「列挙が空」を正直に報告 | **verified on real host**（非 vend は起動途中・readiness timeout の instance で観測。証跡 `docs/evidence/realhost-2026-11-27/`。起動完了後の instance は通常どおり vend することも同日確認）。`window-ops state` の `focusedWindow`/`axTrusted` 出力は実機 AE 2026/2027 双方で確認済み（`window-ops-state-ae2026.json`/`window-ops-state-ae2027.json`）。focusedOnly resolve・`axSuspectReason`・not-found hint は automated test（fake host）— 実機 AE への end-to-end 適用は未検証 | 修正実装済み（observe のみ）・mutation vehicle は未許可 | #406 |

| #357 | panel mutation gate unblock PoC（B-PANEL） | `scripts/poc/panel/ax-vehicle.mjs` + `panel-ax-vehicle-poc.json`。owned AE 2027 で direct `AXUIElementSetAttributeValue` vehicle が ScriptUI palette の resize/move/restore を 3 系統 readback で完走（focused=`AXFocusedWindow`、unfocused=AX 列挙経由）。System Events `set size` は -1712 timeout で否定。AX vend は frontmost 経験に相関（因果未証明）。gate は不変・refuse 継続 | **verified on real host**（mutation vehicle の実測。A-SAFETY class 判定は未了） | 証跡完備・class 判定待ち（#358） | #357 → #358 |

## 不変条件の現行評価

| 不変条件 | 現状 | 根拠 |
| --- | --- | --- |
| PID + 開始 identity | 維持。`sameProcess`（pid+start time、Windows は creation identity）を census/provenance/press 直前に再証明。pid 再利用は別 process として fail-closed | host-processes.ts, session-rebuild.ts:92-173, gui-recovery.ts verifyProcess, supervision-session verifyPid |
| install path | 維持・強化。Windows は `windowsSameInstall` で install 単位 scope（#323）。macOS は executable path + uid scope | script-invocation.ts:1417-1453 |
| OS user/session | 維持。macOS は uid+asid（Aqua session）、Windows は sessionId + `expectedSessionId` probe 内照合。別 session の AE は対象外 | supervision-session.ts, gui-probe.ts:549-560, censusPidVerifier |
| window 帰属（AX→pid） | #330 で census 帰属必須化。`foreign`/`unmatched` は evidence から除外、press は `owned`+frame のみ | gui-recovery.ts:122-138, 1234-1248 |
| 複数版共存 | macOS: bundle-confused AX listing を census 帰属で無効化。Windows: install scope で census、supervision は script-invocation session のみ起動（dispatcher は gap） | #330/#323/#294 |
| PID/HWND 再利用 | pid は start identity で再証明。HWND は press script が同一 run 内で title/class/marker text を再検証（TOCTOU は lease 内に限定、完全には残る） | windows/gui-recovery.ts:757-839, gui-recovery.ts pressButtonIn |
| TOCTOU | lease 保持下で press 直前に再帰属・再一覧。AX listing と press の間の窓は「狭いが残る」とコードが明記 | gui-recovery.ts:1314-1326 |
| 観測不能を正常扱いしない | 維持・強化。census 不能・AX 全滅・unaccounted window・未完了 census は全て degraded/blocked/unknown に倒す。`axSuspect` は起動 grace（5min）のみ例外で、年齢不明は fail-closed | gui-probe.ts, windows gui-probe.ts:425-438 |
| AX 非露出/過渡的空 | #321（AX-invisible modal を census frame で検出、2 連続確認）と #322（起動 grace）で両側をカバー。残る既知の死角: grace 内の真の AX-invisible modal は delayed detection（コードコメントで明記済み） | gui-probe.ts:91-110, 257-313 |
| helper window | #329 修正済み。計測済み app-chrome class（DroverLord 系）は blocking 判定から除外、未計測 helper は safe over-detection を維持 | gui-probe.ts `MEASURED_NON_DIALOG_CLASSES` |
| 期限（bounded wait） | 維持。observer deadline、state deadline、monitor heartbeat staleness → `monitor-lost`。TimeoutError は実測経過を報告（#324） | windows gui-probe.ts:464-527, supervision/state.ts |
| lease/monitor health | 維持。monitor lease 単一 writer、GUI lease 単一 mutator、分離した権限。detached supervisor も同一 lease で重複防止 | supervision/lease.ts, detached.ts, ADR-0005 §3 |

## 概念の区別（混同防止の確認）

- **local / remote / isolated-user**（ADR-0003 の execution mode）は transport/実行場所の区別であり、supervision の観測・mutation 権限とは独立。本監査の全証跡は local mode のみ。remote host の supervision は未証明。
- **所有権（owned/attached/unknown）** は quit・rebuild の権限。census 帰属（#294）は「どの process を観測するか」のみを証明し、所有権・mutation 権限を与えない（supervision-session.ts:103-115 のコメントが明記）。
- **データ隔離**（channel dir の user-private ACL）と **GUI 専有**（GUI lease + census 帰属）は別権限。monitor lease は observation write のみを直列化し、press 権限を持たない。
- **認可（authorization grant）** は `attached` session の操作 class 許可であり、supervision の観測開始条件とは無関係。`unknown` ownership は grant でも解放されない。

## ゲート詳細（rationale / owner / 解除条件 / 最小実機 PoC）

### G1. 対象識別の誤帰属（本監査の中核）— 解除済み（#330/#323/#294 修正）

- 根拠: #330 の bundle-confused AX listing は press が他版 AE の dialog を押し得る唯一の確認済み wrong-target 経路だった。census 帰属 + lease 内再検証で塞がれた。
- 既存 owner: #330（closed 相当の修正 merge 済み、issue は open のまま）。
- 解除条件: 修正の実機再検証（AE 2026+2027 同居で `pressButtonIn` が foreign window を拒否すること）を #288 lane で記録。
- 最小実機 PoC: multi-install host で supervision blocked → auto-safe class の press が対象 pid の window のみに着地することを trace で確認。

### G2. 監視不能 session（fail-closed gap）— 未解除・ブロッカーではない

- 根拠: win32 dispatcher session、native-channel session（両 OS）、win32 detached supervisor は monitor が起動せず `unavailable` を返す。誤対象を操作する方向ではなく「監視が無い」方向の gap であり、US-A2/A3 の「対象外への dispatch/press/terminate は拒否」の AC には適合（拒否 = 監視も mutation も無し）。
- 既存 owner: #294（attestation/配線）、#295（detached の win32 はコード上 follow-up 明記）。
- 解除条件: win32 dispatcher の attestation→monitor 配線の要否を spec で決め、native-channel pid の census 照合方針を決める。
- 最小実機 PoC: win32 で `activateDispatcher` → attach session の `supervisionState()` が `unavailable` でなく観測状態を返すこと（#294 の検証欄に既出）。

### G3. Windows blocking 分類の精度（#329）— 修正実装済み・実機再検証待ち

- 根拠: helper/invisible window が `blocking:true` になると modal 解消後も `blocked`/`recovering` から復帰しない false blocked。安全方向（過剰検出）だが、真の modal と helper の区別がつかないと「有限時間で needs-human」の UX を損なう。
- 実装: `isBlockingWindowsWindow` が計測済み app-chrome class（`DroverLord - Window Class`/`DroverLord - Frame Window`）を blocking から除外。`DroverLord` は Chromium helper ではなく **AE 自身の全 top-level window class**（frame + floating panel）であり、modal が main window を disable すると owner 経由で全 panel が blocking 化していた — 「2 blocking window(s)」観測の直接原因。`#32770` 判定を先に行うため真の dialog は不変、未計測 class は従来通り blocking（fail-safe）。
- 既存 owner: #329。auto-safe class が Windows にゼロのため mutation リスクはなく、A0/A1 ブロッカーではない。
- 解除条件: device-windows で modal→解消後に app chrome のみ残る状態で phase が `running`/`resumed` へ戻ることを実機確認。
- 最小実機 PoC: device-windows で `ui.alert` modal → Script Alert 検出（blocking は 1 件のみ）→ 解消後に helper window のみ残る状態で phase が `running` に戻ること。

### G4. 診断証跡の網羅（#336）— 対象外分類

- 根拠: CEPHtmlEngine の crash report と `~/Library/Logs/CSXS` が `diagnostics()` に含まれず、「surface wedge・host 生存」の証跡が取れない。supervision の対象誤認ではなく診断完全性の問題。
- 既存 owner: #336。
- 解除条件: `darwinDiagnosticSources` に CSXS logDir と CEPHtmlEngine 系 crash pattern を追加（境界は他 Adobe app log を巻き込まない既存 `logFilePattern` の仕組みで担保）。
- 最小実機 PoC: 不要（collector の単体テスト + fixture で十分。実機再現は wedge 再現コストが高い）。

### G5. 起動応答前の監視（A-BOOT = #339）— 別 ticket

- Stage-0 の 3 点目。本監査の範囲外。#339 が「起動前に監視準備・応答前帰属証明」を扱う。#322 の grace・#294 の attestation・#330 の帰属はその入力契約として機能する。

## mutation 有効化の判定（T003）

- 現在有効な GUI mutation は macOS `auto-safe` class `ae-a8n ui.alert` の press のみ（dialog-taxonomy.ts:194-）。Windows は auto-safe class ゼロで press は不活性。いずれも lease + 監査 + 帰属再検証を経る。
- **新規の mutation-disabling 実装 ticket は起票しない。** 未修正 defect（#329）は誤報告方向、残 gap（#294/#295 の未配線側）は監視不存在方向であり、いずれも「誤対象を操作する」経路を新たに開かない。
- 既存 ticket への受入条件追記: #294（残 gap の明確化）、#329（分類精度の受入条件）、#336（診断 gap である旨の分類確認）。

### panel mutation（#343 / B-PLATFORM）— **#358 で resize/restore のみ解除**（mutate-gui、window-ops vehicle）

- 対象: `ae.panel()` の `resize`/`restore`（`mutate-gui` class。実装は `src/panels/` + `src/driver/recover/gui-recovery.ts` の `resizePanelWindow`、契約は `specs/panel-interaction.md`）。window-ops 系（`ae.windowOps()` の move/resize/minimize/restore/maximize/focus、#366）の gate は**別判定のまま fail-closed** — #358 の解除は `ae.panel()` の resize/restore のみを対象とし、window-ops ops は当時 `src/windowops/gate.ts` の既存 refuse を継続した（後に #563 で frame/state 5 op を解除 — 直下の window-ops mutation 節を参照）。panel `move`/dock 系は contract に存在せず引き続き対象外。
- 現状: **`resize`/`restore` のみ許可**。`panelMutationGate()`（`src/panels/gate.ts`）はこの 2 op に `{allowed:true}` を返し、それ以外（型が将来増やす op を含む）は audit citation 付きで refuse する。vehicle は compiled `scripts/isolated-session/window-ops` helper の `act --op resize`（`AXUIElementSetAttributeValue(kAXSizeAttribute)`）一本 — System Events `set size` vehicle（`RESIZE_PANEL_SCRIPT`）は実機否定済みのため削除済み。
- 多層防御（gate とは独立に常時有効・#358 で不変）: census 帰属 `"owned"` 必須（`foreign`/`unmatched`/`unproven` は mutation・capture とも拒否）、GUI lease + audit、lease 内の frame/title/subrole 再検証（4pt tolerance、`ambiguous` は refuse）、process identity 再証明、mutation outcome 不明時は `indeterminate` で再観測要求・blind resend 禁止。
- #358 class 判定の根拠: #357 PoC 証跡（`docs/evidence/realhost-2026-11-27/`）+ #358 end-to-end run（同ディレクトリの `panel-mutation-verify*.json`）— owned AE 2027 の実 ScriptUI palette に対し window-ops `act` vehicle で resize → measure → restore が AX readback・CGWindowList census bounds・ScriptUI 自己申告の 3 系統一致で完走。AX 列挙は app が一度 frontmost になった後にのみ vend される観測（#406）を踏まえ、`ae.panel()` の observe は window-ops `state`（AXUIElement 列挙 + `AXFocusedWindow`/`AXIsProcessTrusted`）+ 実 census 帰属へ realign 済み — System Events `UI elements` 列挙は AE でほぼ空のため廃止。`AXFocusedWindow` 経路は observe-only のまま（mutation vehicle なし）。

#### #357 real-host PoC 結果（2026-11-27、owned AE 2027、証跡 `docs/evidence/realhost-2026-11-27/panel-ax-vehicle-poc.json` ほか）

旧来の解除条件に対する実測:

- **(b)「panel が resize vehicle に応答するか」— 条件付きで回答済み。** spec が想定した System Events `set size` vehicle は **否**: AppleEvent timeout（-1712）に加え、System Events の `UI elements`/`windows` 列挙は AE に対しほぼ空（`AXMenuBar` のみ〜2 window）を返し、そもそも対象 element に到達できない。**代替 vehicle は肯定的に実証**: 直接 `AXUIElementSetAttributeValue(kAXSizeAttribute/kAXPositionAttribute)` が、(i) `AXFocusedWindow` element 経由（focused window のみ到達可能）と (ii) `AXWindows`/`AXChildren` 列挙経由（`window-ops act`、**unfocused window にも有効**）の両方で、実 ScriptUI resizeable palette に対し resize/move/restore を完走させた。検証は AX readback・CGWindowList census bounds・ScriptUI 自己申告（`Window.size`/`bounds`）の 3 系統一致。
- **(c) 座標系の一意性 — 確認済み。** AX frame・census bounds・ScriptUI geometry は全て global display points（top-left origin）で一致。DPI/pixel 換算は介在しない（ScriptUI `size` は 24px の window chrome を除く content size を返す差分のみ）。
- **(a) A-SAFETY class 判定 — 未了（人間/A-SAFETY 権限）。** 本証跡は判定の入力であり、gate 反転の根拠としては #358 での明示的な裁定が必要。

PoC が新たに明らかにした事実（contract 設計に影響）:

- **AX window 列挙は「app が一度 frontmost/active になった後」にのみ populate される観測**（owned launch で 5 分超・`open` activation 後も 0 の例と、frontmost 化直後に 2→4 window が vend された例の両方を記録）。起動完了のみでは不十分。厳密な trigger（frontmost 因果か初回 AX write か経過時間か）は未分離 — **unknown として記録**。
- **列挙経路は 2 系統あり等価でない**: System Events `UI elements`（`LIST_WINDOWS_SCRIPT` が使う経路）は AE でほぼ空、AXUIElement `AXWindows`/`AXChildren`（window-ops helper 経路）は frontmost 後に正常列挙。`ae.panel().identify()` は前者 + census 帰属のため現状 `not-found` を返し続ける — **panel resolve を window-ops 型の census-first/AXUIElement 解決へ移すか、window-ops を panel vehicle として使うかは #358 の設計判断**。
- **`AXFocusedWindow` vehicle は focus 依存**: 他 window が focus を持つと palette は原理的に到達不能（実測: activation で focus が main window へ移り、focusedOnly resolve は `not-found`、guard なしの直接 set は誤対象を打ち得る）。契約上は「census-first resolve → AX element → set → identity 再検証 → bounded postcondition」が必須で、focused 経路には「focused element の frame が期待 census frame と一致する時のみ mutate」の guard が要る。
- **負例確認**: foreign AE 2026 の census windowNumber を locator にした resolve は `not-found`/`unproven` で拒否。owned-attribution の fail-closed は実機でも維持。

#### 提案 vehicle contract（#358 への入力、A-SAFETY 裁定待ち）

1. **resolve**: census-first（windowNumber → pid 帰属 → frame）。AX 列挙が空でも census row は存在するため、`AXFocusedWindow` または AX 列挙の frame と census bounds を照合して `AXUIElement` を得る。title は locator hint のみ。
2. **identity re-verify**: mutate 直前に focused element / 列挙 element の frame・title・subrole を期待値と 4pt tolerance で再照合。不一致・ambiguous は refuse。
3. **bounded postcondition**: set 後に同 element の readback + CGWindowList census bounds の再読で要求 frame を確認。timeout は `indeterminate`、blind resend 禁止（ADR execution-model の UNKNOWN non-resend を継承）。
4. **vehicle**: `AXUIElementSetAttributeValue` 直接呼出（window-ops helper 系）。System Events `set size` は AE では使用不可（-1712 timeout 実測）。
5. **no-resend / owned-attribution**: 既存の lease + audit + `attribution==="owned"` + process identity 再証明をそのまま適用。focused 経路は「focused のみ」という構造的制約を contract に明記し、unfocused window は列挙経路か `not-found`。

#### 判定への推奨（recommendation for A-SAFETY authority — 自己承認ではない）

- **部分解除を推奨**: window-ops vehicle（列挙経路）による `resize`/`move`/`restore`/`minimize`/`maximize` 相当の mutate-gui class は、上記 contract を `specs/workspace-editing.md` §9 と `specs/panel-interaction.md` に反映した上で auto-safe 相当と判定する材料が整った。`AXFocusedWindow` 経路は observe のみのままが安全（mutation vehicle としては focus 依存が強すぎ、guard を production helper に実装するまでは不許可を維持推奨）。
- **`ae.panel()` の resize/restore**: spec の vehicle 記述（System Events `set size`）は実機で否定済み。#358 で spec を direct-AX vehicle に改訂し、panel resolve を window-ops 型に揃えた上で、window-ops と同じ class 判定を適用するのが筋。~~現時点での推奨は keep-closed~~ → **#358 で裁定済み: resize/restore のみ許可**（上記「現状」参照。window-ops ops 自体の gate は別判定で fail-closed 継続）。
- **残る unknown**: AX vend の正確な trigger（frontmost 因果は未証明）/ System Events vs AXUIElement 列挙の乖離原因 / docked-region・minimize/zoom variant・Windows lane（#358 で `ae.panel()` identify の解決経路変更は完了）。

- 解除条件（再掲・改訂・#358 で充足）: (a) 本監査で panel/window resize class を auto-safe 相当と判定 → **#358 で `ae.panel()` resize/restore に限り充足**（window-ops ops は別判定）、(b) ~~owned AE での resize vehicle 実機検証~~ → **達成（direct-AX vehicle、System Events vehicle は否定）**、(c) ~~座標系一意性~~ → **達成（points 一致を実測）**、(d) ~~spec/contract 改訂~~ → **#358 で `specs/panel-interaction.md` 改訂済み**。残る実質条件は window-ops ops 自身の unblock（別 ticket）と docked/Windows lane。
- 最小実機 PoC: `docs/evidence/realhost-2026-11-27/panel-ax-vehicle-poc.json` が ScriptUI palette への resize→move→restore 往復を 3 系統 readback で記録済み。#358 の production-path e2e 証跡は同ディレクトリの `panel-mutation-verify*.json`。

### window-ops mutation（#366 / B-WORKSPACE）— **#563 で frame/state 5 op を解除、`focus` は refuse 継続**（mutate-gui、window-ops vehicle）

- 対象: `ae.windowOps()` の `move`/`resize`/`minimize`/`restore`/`maximize`/`focus`（`src/windowops/` + `src/api/scene/window-ops.ts`、契約は `specs/workspace-editing.md` §5/§9/§13）。
- 現状: **`move`/`resize`/`minimize`/`restore`/`maximize` の 5 op を許可**。`windowOpsMutationGate()`（`src/windowops/gate.ts`）はこの 5 op に `{allowed:true}` を返し、`focus` および型が将来増やす op は audit citation 付きで refuse する。
- #563 class 判定の根拠: #358 と同一の証拠鎖 — vehicle は #357 PoC（`docs/evidence/realhost-2026-11-27/panel-ax-vehicle-poc.json`）で resize/move/restore を 3 系統一致で完走済み、帰属は #330/#534 の `axPidScoped` で identical-frame foreign twin 混在下でも `owned` を実機証明済み、座標系は points 一致を実測済み。5 op は全て window 属性の set であり app を activate しないため、console session の foreground を奪取しない。`minimize`/`maximize`/`restore` も同一 vehicle・同一 identity 再検証経路（`AXMiniaturized` set / display bounds frame set）であり、新規 vehicle・新規帰属経路を導入しない。
- **`focus` は意図的に refuse のまま**: `focus` は app activate + AXMain + AXFocused + AXRaise で対象 app を console session の前面へ出す foreground 操作であり、goal 制約の「認可済みの有限な前面操作」とは別の認可 class を要する。B-IME §5.3 の focus-holder 証明（`#focusHolder` readback）は実装済みだが、前面化そのものの許可は本判定の対象外 — 別途 A-SAFETY/goal 裁定が必要。`focusedOnly` resolution（#406）も構造的に observe-only で、mutation は gate の如何に関わらず controller が refuse する（変更なし）。
- 多層防御（#358 と同一・不変）: census 帰属 `"owned"` 必須（`foreign`/`unmatched`/`unproven` は `unproven` で mutation 前に拒否）、`attribution` 未証明・frame 読取不可は refuse、GUI lease + audit、helper 内での title/subrole/frame identity 再検証（`stale-locator`/`ambiguous-target` refuse）、bounded postcondition wait（timeout は `indeterminate`、blind resend 禁止）、`focusedOnly` は構造的 refuse。
- Windows lane: `windowOpsCapabilities("win32")` は従来通り全 op `unsupported` — 本判定は macOS のみ。
- 検証レベル: contract は automated test（`test/window-ops.test.ts`）。vehicle の real-host 証跡は #357 PoC が既存。production `ae.windowOps()` の real-host e2e は #563 で実施済み（`docs/evidence/realhost-2026-12-01/windowops-e2e-563.json`、owned AE 2027・census 帰属 `owned`）: `move`/`resize`/`maximize` は performed（frame readback 一致・reset 復元確認）、`focus` は gate refuse を確認。`minimize`/`restore` は **AE の titled surface が `AXMiniaturized` を vend しない**ため vehicle が AX error -25205 で失敗し `indeterminate` を正直に返す — untitled floating palette は locator で一意に解決できないため、現行 AE では実行可能な minimize/restore 対象が存在しない。capability table はこの結果を反映（move/resize/maximize = verified on real host、minimize/restore = automated test のまま）。

### AX 非 vend の AE への window 到達（#406）— observe のみ許可、mutation は不許可

- 背景: #337 real-host PoC（証跡 `docs/evidence/realhost-2026-11-27/`）で、起動途中・readiness timeout に至った owned launch と foreign AE 2026 において `AXChildren`/`AXWindows`/AppleScript `windows of process`/`UI elements of process` が **0 件**であることが実機確認された（対照アプリは正常に AX を expose するため TCC/権限起因ではなく、`AXIsProcessTrusted=true`）。`AXFocusedWindow` のみが実 window（frame・role を持つ AX element）を返す。ただし同日の追試（同証跡 README 末尾）では、起動完了後の AE 2026/2027 が通常どおり AX window を vend することが確認されており、**非 vend は絶対的性質ではなく起動 phase 依存**と読むのが現時点の正しい前提 — 起動直後こそ supervision が必要とする局面である。
- 現行の fail-closed は維持される: 列挙が空なら `ae.panel()`/`ae.windowOps()`/`ae.dockedPane()` の target resolve は `not-found` で拒否し、supervision の window 判定は `axSuspect`（+ 新設の `axSuspectReason`）で「AX tree が信用できない」ことを明示する。誤って「window 無し = clean」と読む経路はない。
- 追加した observe-only 経路: `ae.windowOps(locator, { focusedOnly: true })`。`window-ops state` が報告する `AXFocusedWindow` の属性（title/role/subrole/frame/miniaturized/main/focused）を locator および CGWindowList census の frame 照合（AX point == census point、実機計測済み）で `PanelTarget` に解決する。`resolution: "focused-window"`、`windowIndex: null`（列挙 index は存在しない）を報告し、unfocused window を名指す locator（例: 別の `windowNumber`）は `not-found` を返す — 推測で別 window に retarget しない。
- **mutation は許可しない**: focusedOnly 下では `move`/`resize`/`minimize`/`restore`/`maximize`/`focus` が gate の如何に関わらず `refused` で失敗する（`WindowOpsController.#mutate` が構造的に拒否）。理由: `act` vehicle は AX window 列挙を再 list して identity を照合する設計であり、列挙が空のホストでは vehicle 自体が機能しない。実機 PoC が証明した「AXFocusedWindow element への直接 `AXUIElementSetAttributeValue(kAXSizeAttribute)`」は有望だが、**別 vehicle・別 identity 規則・別 postcondition を要し、A-SAFETY review なしに配線してはならない**。
- 検証レベル: AX 非 vend 挙動と AXFocusedWindow の frame 一致は **verified on real host**（2026-11-27 証跡）。focusedOnly resolve は #357 第二セッションで実機 AE に対し `resolution: "focused-window"` + census `windowNumber` 解決を確認（**verified on real host**）。`axSuspectReason`・not-found hint は **automated test**（fake host）のみ。
- 解除条件（mutation を将来許可する場合）: (a) AXFocusedWindow element を直接 address する vehicle の設計（identity = census windowNumber + frame、postcondition = CGWindowList readback）、(b) focused 依存の制約（unfocused window は原理的に到達不能）の contract 明記、(c) 実機での resize/restore 往復証跡、(d) 本書への追記と gate flip の明示的 commit。
- 最小実機 PoC: `docs/evidence/realhost-2026-11-27/ax-focused-window-resize.json` が既に resize→restore の frame 一致を記録済み。focusedOnly `state()` を実機 AE に向けて実行し `resolution: "focused-window"` と census `windowNumber` が返ることを確認するのが最初の確認項目。
- **#357 第二セッション追記**: 「起動完了後は vend する」の読みは不十分だった。起動完了・transport 応答済みの owned launch でも、app が一度も frontmost になっていない間は 5 分超 `windows: []` が続いた一方、frontmost 化の観測と同時に列挙が populate された（`panel-ax-vehicle-poc.json`）。vend の trigger は「起動 phase」ではなく「activation/frontmost 経験」に相関する可能性が高い（因果は未証明）。この局面でも `AXFocusedWindow` は常に機能し、census-first + frame 照合で windowNumber まで resolve できる（実測）。詳細と vehicle contract 案は直上の panel mutation 節を参照。

### drag-drop（#422 / #427 / B-WORKSPACE）— `drop-file` + 実証済み `element-drag` class を解除、`other` は refused 継続

- 対象: `ae.dragDrop()` の 2 kind（`src/dragdrop/` + `src/api/scene/drag-drop.ts`、契約は `specs/workspace-editing.md` §5/§9/§10）。vehicle は compiled `scripts/isolated-session/input-drag` helper（CGEvent press/move/release + `vend=fileurl` NSDraggingSession file drop）。
- class 判定（#422 → #427 で更新）: `drop-file` = mutate-gui target-scoped **許可**（#422）。`element-drag` = 同じ mutate-gui class で、**#427 で宣言 element class ごとの部分許可に改訂** — `project-item` / `timeline-layer` の in-app reorder と `panel-tab`（dock↔float tear-off、#427 実機で機構実証済み）のみ許可、`other`（未宣言・任意の in-app drag）は **refuse 継続**。request の `element` field が gate 判定と readback oracle（`project.items` / `comp.layers` 順、または `panel-tab` は census window-count）を選択する。
- #427 判定の根拠: 許可対象は #411 real-host PoC（証跡 `docs/evidence/realhost-2026-11-27/drag-alt-411/`）が owned AE 2027 で再現した 2 class と厳密に一致 — Project panel item reorder（`projectOrderChanged:true` ×2 再現）と Timeline layer reorder（`layerOrderChanged:true`、`[C,B,A]→[B,C,A]`）。機構（lease atomic・segment 間 census 再検証・abort・no-resend・DOM delta oracle）は #422 実装済みで、#427 はその実機 e2e を `element-drag` に拡張した。`panel-tab` tear-off は #411 で oracle 未検証（drag 受理・変化なしの記録のみ）だったが、#427 の実機 e2e（`docs/evidence/realhost-2026-11-28/element-drag-427/run.json`）で raw CGEvent tab drag が owned census window count を 2→3 に変化させることを確認し、workspace 変化が DOM readback に見えないため専用の pid-scoped census window-count oracle で検証する class として許可した。`element` 宣言は caller の intent であり UI element の実同定ではない — 機械的防御は従来どおり「両端点が re-verify 済み owned frame 内 + census topmost-owned + lease + oracle」の envelope が担う。この限界は正直に記録する。
- 防御層（gate とは独立に常時有効）: fail-closed `dragDropMutationGate()`、GUI lease が drag sequence 全体を atomic に保持、両端点は locator 再解決 frame 内 + census topmost-owned 検証（aux panel・foreign window は refuse）、element-drag は segment 間 census 再検証で abort（foreign 化で release-at-last-verified・`indeterminate`/`stale-locator`。`panel-tab` のみ drag 対象自身の floating window が topmost になるのを許容する pid-only 判定 — foreign pid は引き続き abort）、`indeterminate` で never resend、postcondition は宣言 element に応じた oracle（`project-item`/`timeline-layer` は `project.items` または active comp の `comp.layers` 順の DOM delta、`panel-tab` は owned-pid census window-count delta）。
- file-drop vehicle の正直な限界: NSDraggingSession の内部 segment は外部から再検証できない atomic vehicle であり、「drag 中の focus 変化で途中 abort」は file-drop には適用されない。pre-flight census gate と post-drop oracle で挟む設計であり、この差分を contract・証跡の両方に明記する（`src/dragdrop/types.ts` の safety doc 参照）。
- 検証レベル: contract は automated test（fake ops、`test/dragdrop.test.ts`）。vehicle + oracle は #411 + #422 の real-host e2e で verified on real host。#427 の production-path e2e（`scripts/poc/drag/element-427.mjs`、証跡 `docs/evidence/realhost-2026-11-28/element-drag-427/`）は実機で試行したが、foreign AE ウィンドウの occlusion・owned aux/floating panel・#406 AX non-vend により clean な verified run を完了できなかった — 途中経過で (a) `countDelta !== null` が flat delta を verified と誤判定する oracle bug、(b) panel-tab tear-off 中に drag 対象自身の floating window が topmost になると segment 再検証が abort する問題、の 2 defect を発見・修正済み。`panel-tab` の機構自体は run1 の raw probe で census window count 2→3 を実測済み。続く検証 run（証跡 `docs/evidence/realhost-2026-11-28/element-drag-verify/`）で production path の `element-drag`/`timeline-layer` reorder が **verified on real host** に到達（run2: `verified:true`、`comp.layers` 順序 delta 実測、owned AE 2027・foreign AE 2026 非接触）。`project-item` は同 run で drag posting まで確認されたが AX pane rows が vend されず座標が推定値のため `indeterminate`（機構ではなく targeting の問題）、`panel-tab` production e2e は未検証のまま — run3 では drag 途中に foreign `UserNotificationCenter` window が topmost 化し segment 再検証が設計どおり abort した記録を残す。

### menu invoke（#360 / #509 / W1・W3）— **top-level menu 限定で解除**（mutate-gui、menu-ax AXPress vehicle）

- 対象: `ae.menuBar().invoke(locator)`（`src/menus/` + `src/api/scene/menus.ts`、契約は `specs/workspace-editing.md` §5/§6/§13）。vehicle は compiled `scripts/isolated-session/menu-ax` helper の verify-then-`AXPress`（`AXUIElementPerformAction`、session 内で全 title を再検証してから press）。
- 現状: **`menuInvokeGate()`（`src/menus/gate.ts`）が top-level menu の allowlist で判定** — `コンポジション`/`Composition`、`レイヤー`/`Layer`、`エフェクト`/`Effect`、`アニメーション`/`Animation`、`表示`/`View`、`ウィンドウ`/`Window`（ja+en、実測 title は `menu-observe-509.json`）のみ `{allowed:true}`。`Apple`/`After Effects`（Quit を含む app menu）、`ファイル`/`File`（save/close/revert + import/export の filesystem mutation）、`編集`/`Edit`（cut/copy/paste/clear の clipboard shared-state + 破壊的 clear）、`ヘルプ`/`Help`、および一覧にない title（未対応 locale を含む）は **refuse 継続**。gate は解決済み `titles[0]`（menu bar title）を見る — locator は resolve 直後・press 直前に再観測されるため、title 偽装や menu 移動は `stale-locator`/再解決拒否で処理される。
- #509 class 判定の根拠: real-host 証跡2件 — `menu-invoke-reverify-509.json`（`invokeMenuItem` verdict `clicked` 64ms → +942ms で `別名で保存` window 出現、WindowServer census の新規 windowNumber で検出）と `menu-invoke-inactive-509.json`（**press 直前に Finder を activate し AE を非 frontmost にした状態で +815ms に同 dialog 出現**）。vehicle は cursor を動かさず app を activate せず、対象 pid の AX tree にのみ作用する — window-ops の direct-AX vehicle と同じ非干渉 class。dispatch は AppKit の menu tracking を経由せず `AXPress` action として直接配送されるため、PostToPid pointer が menu tracking を駆動しない実測（`menu-pointer-509.json`）とは独立の経路。
- 除外 menu の残リスク評価: File/Edit/app-menu/Help は「到達可能になるコマンドに quit・project close・filesystem 書込み・clipboard 共有 state が含まれる」ため、対象限定原則に照らして別 class 判定を要する。Layer/Effect/Animation/Composition 内の `削除` 系コマンドは project scope・owned instance 限定・undo 可能であり、drag-drop の `element-drag` 許可 class（#427）と同じリスク水準と判定。
- 多層防御（#358/#427 と同一・不変）: owned census 帰属 + GUI lease + audit、resolve→press 間の in-session title 再検証（`changed`/`not-found` → `stale-locator`、blind resend なし）、`failed` → `indeterminate`、postcondition は caller の readback（checkmark flip は closed-menu mark caching で当てにならない — dialog oracle は census new-window で取る）。
- console session: mutator も observer と同じく console session で動作する — vehicle が target-scoped `AXPress` のみで cursor/focus を動かさず、実機で **target 非 frontmost でも dispatch を確認済み**（`menu-invoke-inactive-509.json`）。ADR-0010/goal revision の channel 別 posture と同型。surface constructor の console refuse は default のまま残し、`menuBarForTarget` が非破壊 channel として明示 opt-in する。
- 検証レベル: vehicle dispatch は **verified on real host**（上記2証跡、owned AE 2027）。production `ae.menuBar().invoke` の real-host e2e も **verified on real host**（`menu-invoke-gated-509.json`: 許可 scope `ウィンドウ>オーディオ` が gate 経由で `invoked`、拒否 scope `ファイル>別名で保存...` が gate refuse — console session 内で完走）。
- 解除条件（さらなる scope 拡大）: File menu（import/export = filesystem mutation class の個別審査）、Edit menu（clipboard shared-state + 削除の個別審査）、app menu は原則対象外（Quit は `ae.close` の管轄）、未対応 locale は title 実測後に個別追加。

### workspace switch（#363 / W1・#509）— **解除**（mutate-gui、menu-ax AXPress vehicle の cleared scope 内）

- 対象: `ae.workspace().switchTo(name)`（`src/workspace/` + `src/api/scene/workspace.ts`、契約は `specs/workspace-editing.md` §3 W1/§5/§10/§13）。vehicle は上記 menu invoke と同一 — `Window > Workspace`（ja 実測 `ウィンドウ > ワークスペース`）submenu の leaf item への verify-then-`AXPress`。
- 判定: **許可**。Workspace submenu は #509 で解除された top-level menu（`Window`/`ウィンドウ`）の配下にあり、press 対象は「workspace 切替」という単一の UI 意味に限定される（menu path は `DEFAULT_WORKSPACE_MENU_PATHS` の宣言 locale のみ解決、AX 観測 title による解決・座標 fallback なし — spec §6）。postcondition は menu checkmark の反転で、vehicle が実機で dispatch を証明したのと同じ observable を readback する。invoke verdict の `clicked`/`missing`/`nomenubar`/`changed`/`not-found`/`failed` は `MenuController` と同じ写像（`clicked` のみ成功、`failed` → `indeterminate`、resend なし）。
- 多層防御: `workspaceMutationGate()`（`src/workspace/gate.ts`）が `switch` のみ許可・`arrange` は refuse 継続。さらに controller が press 直前に解決済み `titles` を `menuInvokeGate()` の cleared-scope allowlist へ通す — workspace gate が class を許可しても、解決先 top-level menu が File/Edit/app-menu/Help や未宣言 locale なら refuse（`authorizeMenuInvoke` seam で override 可能、default は本 gate）。
- `arrange` は **refuse 継続**: vehicle は CGEvent panel drag であり production 実装も A-SAFETY clearance も存在しない（`WorkspaceSurfaceOps.drag` は意図的に未配線）。
- console session: mutator は observer と同じく console session で動作（`allowConsoleSession: true`）— target-scoped `AXPress` で cursor/focus を動かさず、target 非 frontmost での dispatch が実機証明済み（`menu-invoke-inactive-509.json`）。
- 検証レベル: vehicle dispatch は verified on real host。workspace switch の real-host e2e は `docs/evidence/realhost-2026-12-01/workspace-switch-509.json` を参照。
- 解除条件（さらなる scope）: workspace submenu 内の `新規ワークスペース…`/`ワークスペースをリセット` 等の command item は switchTo の name 一致対象に含まれ得るが、menu invoke class としては同一 cleared scope — dialog を開く item の実行は caller の選択であり、AE が modal を出した場合は既存の dialog supervision が引き継ぐ。

### timeline mutation（#509 / #603 / B-WORKSPACE）— **scrub のみ許可・他 op は refuse 継続**（mutate-gui、session/hid-tap CGEvent mouse vehicle）

- **2026-12-03 A-SAFETY disposition**: `scrub` op のみ permit（`src/timeline/gate.ts` の `PERMITTED_OPS`）。`select-row` / `navigate-keyframe` は DOM oracle（selection readback・keyframe landing）の real-host 未検証のため refuse 継続。裁定根拠: scrub の postcondition oracle（`comp.time` ±1 frame）は real-host 証跡が実際に動かした信号そのものであり、手動 channel matrix・自動 calibrate run の両方で着地を確認済み。spec §13 の要求（mutate-gui target-scoped・lease+audit・owned attribution・再解決・bounded postcondition・no-resend）は controller に実装済み。cursor-motion class 契約は spec §3.4 で定義済み。production-path real-host e2e は gate 解除後の検証項目として残る（panel mutation の PoC→permit→e2e と同じ順序）。

- 対象: `ae.timeline()` の `scrub`/`selectRow`/`navigateKeyframe`（`src/timeline/` + `src/api/scene/timeline.ts`、契約は `specs/workspace-editing.md` §3 W2）。vehicle は session-tap / HID-tap の CGEvent mouse（drag・click）。
- 現状: **`timelineMutationGate()`（`src/timeline/gate.ts`）は `scrub` のみ許可、`select-row`/`navigate-keyframe` は refuse**（2026-12-03 disposition）。mouse vehicle は `src/input/darwin.ts` の segmented drag + `src/api/scene/timeline.ts` の mouse ops として production 配線済み（#603 / PR #604）。preflight の channel 検査は第二の防衛線として残る。
- cleared 済み class との差分（本 class 判定の核心）: これまで解除した vehicle は全て「cursor を動かさず app を activate しない」target-scoped channel（AXPress・CGEventPostToPid click）だった。session/hid-tap mouse は **ユーザーの実 cursor を対象座標へ動かし、gesture ごとに対象 window の topmost/frontmost を要求する** — ADR-0010 amendment（2026-12-02）の channel matrix で `CGEventPostToPid`/SkyLight `SLEventPostToPid` の mouse post が mechanism-absent と実測されたため、timeline の docked custom-drawn UI に対する唯一の実証済み channel が cursor-motion を伴う class になった。これは `allowConsoleSession` opt-in（`src/driver/recover/gui-recovery.ts`）が扱う「console session で cursor が動く」リスクと同種であり、menu-ax の cleared scope には含まれない — **cursor-motion を許容する operation class の契約化が解除の前提**。
- real-host 証跡（現時点・判定入力）:
  - `docs/evidence/realhost-2026-12-02/timeline-channel-matrix-509-manual.json` — 手動 session で session-tap / hid-tap の drag が `comp.time` を実際に移動（0→156→299）、click が CTI を移動。**channel の verified on real host**（手動経路）。
  - `scripts/poc/timeline/calibrate.mjs` の自動 sweep は 20+ 回の `mechanism-absent` を記録したが、根本原因は入力方式ではなく **対象 UI の不在** — デフォルト workspace で Timeline を含む dock group が `Sub2Vis=false` に collapse 永続化されていた（workspace XML `prop.map` dock tree で診断・`src/workspace-xml/docktree.ts` に parser 実装済み）。workspace を `すべてのパネル` へ reset し XML 由来の panel rect で sweep を bounded にする修正後も、foreign fullscreen window による環境干渉で clean automated `calibrated` は未取得。
  - **2026-12-03 追記 — clean automated `calibrated` を取得**: `docs/evidence/realhost-2026-12-02/timeline-calibrate-509-auto.json` outcome=`calibrated`、`rulerFrame {x:579.2, y:816, w:1250, h:10}`、`framesPerPx 0.24`、residual AE 0。到達を可能にした修正: (i) workspace reset の submenu exact-match 不発（`n is "すべてのパネル"` が実 item 名に一致せず switch 未実行だった）を prefix+index click+active-name verify へ、(ii) marked 済み Timeline menu item でも click を実行（`(なし)` binding の解消は click のみが行う）、(iii) `workspaceTimelineRect` が stale file（active workspace のみ quit 時に書換）を信用していたのを freshest-match へ + localized band 不発時の full-window fallback sweep、(iv) workspace switch が comp viewer を閉じ `activeItem` が null 化するため `openInViewer` を switch 後へ移動。いずれも PoC script 層の修正であり、product path（`ae.timeline().scrub`）の real-host 証跡ではない — (a) の「production-shaped 経路」要件は未充足のまま。
  - FFY 契約は維持: probe 点の topmost が foreign pid なら yield（`interfered-foreign-window`）、census は `onScreen` window のみ評価（別 Space の foreign window を誤って「topmost でない」と読んで注入する hole を修正済み）、frontmost attestation は gesture ごとに再検証。
- 多層防御（実装済み・gate とは独立）: census 帰属 `"owned"` 必須、GUI lease + audit、pane/row/ruler geometry の毎回再解決（`stale-locator` で再校正要求・座標の記憶 fallback なし）、postcondition は `comp.time`/selection DOM readback の bounded wait、`indeterminate` で never resend。
- disposition 後の残件: (a) ~~A-SAFETY class 判定~~ — **済**（2026-12-03、scrub のみ permit）。(b) `ae.timeline().scrub` production path の real-host e2e — `comp.time` ±1 frame 着地の実機証跡を gate 解除済みの経路で取得（panel mutation と同じ PoC→permit→e2e の順序）。(c) selectRow の click→selection readback oracle 実機一致 — 未許可 op の追加 permit 判定材料。layer-reorder は `element-drag`/`timeline-layer` として #427 で verified on real host 済み。(d) select-row / navigate-keyframe の DOM oracle 実機検証後の個別 permit 判定。
- **2026-12-14 追記 — `calibrate-ruler` の probe 契約を #660 で硬化（disposition 判定材料の更新）**: `TimelineController.calibrateRuler` は引き続き `timelineMutationGate()` で refuse されるが、許可判定に供する契約面を以下へ強化した。(i) 探索領域は pane 上端〜最上段 framed row の **ruler-only band に限定**し、framed row を持たない pane は sweep せず refuse（任意 30%/55% band sweep は廃止）。(ii) 各 act は **positive ownership 証明**を要求 — act 直前と awaited `comp.time` pre-read 直後の両方で pane 再解決（pid + pane axPath + frame 一致）・`project.state.activeItem` が対象 comp・topmost census が owned pid を返すこと。不一致・foreign・unattributed は act を skip し、identity drift は `stale-locator` で op 全体を停止。(iii) delivery outcome を型付きで記録（`posted`/`not-sent`/`skipped-*`/`failed`/`refused-budget`）— vehicle の `false` は proven non-post、throw・post-read 喪失は unknown outcome として **以後の act を全て停止**（blind retry なし）。pre-read 不能時は mutation 前に skip。(iv) act 総数・経過時間の **hard budget**（既定 48 acts / 60s、monotonic — yield budget の reset なし）を宣言し、超過は `refused-budget` で停止。(v) frames-per-px は **双方向 slope の一致**（相対差 ≤25%）を要求し平均で誤魔化さない。time origin は click anchor + **独立した第二 click** の観測 frame が予測 ±1 frame 以内であることを要求 — NaN・非正・矛盾 geometry は fail closed。(vi) 発行 geometry は pid + pane axPath + comp + timestamp の **provenance** を持ち、`scrub` は calibration 後に pane を **再解決**して provenance・frame 包含を再検証 — pre-calibration の pane frame を drag に再利用しない。caller 供給 ruler は provenance があれば同じ freshness 検証を通る（当時の契約 — 後述の残存ACで必須化へ変更）。negative fake test 13 件追加（null census・foreign 途中出現・pane/active-comp drift・not-sent/throw/lost-read・budget 超過・provenance mismatch）。
- **2026-12-14 追記② — #660 残存AC（レビュー指摘）の是正**: (i) **T01 実 comp identity** — `project.state.activeItem` が session-scoped な `project.items` 1-based index（`itemIndex`）を返すようになり（host/a8n.js、reference equality scan — 同名 comp を区別）、`calibrateRuler` の active-comp 証明は name 一致ではなく **itemIndex の確立と全 probe での同一性**を要求。host が index を報告しない場合は最初の probe 前に refuse。(ii) **T05 freshness の完全化** — `TimelineRulerGeometry.provenance` は必須化され、pid・pane axPath・comp name・**compItemIndex**・window identity（windowIndex→windowNumber）・pane frame・**comp.info signature**（duration/frameRate）・timestamp を束縛。`scrub` は `#requireFreshRuler` で全軸を再検証 — caller 供給の provenance 無し ruler は `stale-locator` で refuse（**omission は許可根拠にしない**）。検証は2箇所: 解決直後と、awaited `comp.time` origin read の **直後・dispatch 直前**の再解決+再検証。pane frame は双方向包含、comp signature 不一致は `stale-locator`、readback 喪失は `unavailable` で fail closed。zoom/scroll は readback 不能のため provenance doc に honest residual として明記。(iii) **T02 delivery outcome** — `TimelineDeliveryOutcome`（`posted`/`not-sent`/`partial`/`unknown`）を `TimelineMouseOps` の戻り値契約に追加。`false` は **全 segment が未配送であることを vehicle が証明できる場合のみ** proven non-post（segmented drag の pre-press census 失敗・`press` not-performed）；途中 yield/失敗は throw＝unknown で `indeterminate`、部分配送可能な vehicle は `"partial"`/`"unknown"` を返す義務。`#post` と calibrate probe の両方で not-sent→`refused`/safe miss、partial/unknown→op 停止を型で強制。negative fixture 追加: 同名 comp の itemIndex 差し替え・itemIndex 非報告 host・provenance 無し caller ruler・pre-dispatch read 中の comp drift・scrub の not-sent/unknown vehicle。
- 検証レベル: channel 応答は **verified on real host**（manual + automated PoC calibrated）。ruler geometry 導出（`src/timeline/ruler-geometry.ts`）と segmented drag vehicle は **automated test** + real-host PoC 証跡。`ae.timeline().scrub` production path の real-host e2e は **未取得**（gate 解除により取得可能になった段階）。

## 未確認事項（unverified として明記）

- #321/#322/#323/#324/#330 の各修正は実機で**発見**された defect への修正であり、修正後の実機再検証は #288（Windows 11 + macOS AE 2026/2027 matrix、freeze 後受入）に委譲されている。現時点の検証レベルは `automated test`（fake host）+ 実機発見時の観測証跡。
- #295 detached supervisor の「親 process 終了後も heartbeat が更新され続ける」は契約・fake test のみ。実機での継続性は未確認。
- #313 の dispatcher 再 activation は fake contract test のみ。実機 AE での再配信確認は #288 受入。
- remote / isolated-user mode での supervision は一切未証明（scope 外、fail-closed）。
