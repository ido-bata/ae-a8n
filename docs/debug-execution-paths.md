# 実機検証入口の棚卸し（#641 D02 / #636 継続）

`debug-execution` 契約（#636）に基づく、native 実機の起動・観測・操作・検証に到達しうる全入口の一覧。分類は入口の**機構**と**現行の認可状態**を分けて記録する。認可状態が `unverified` の入口は、qualified route が証明されるまで起動前 BLOCKED であり、実機実行の許可を意味しない。

計測基準: `release-0-8-0`（PR #640 merge 後）。ファイル列挙は `find scripts/` の実測、native surface は `CGEvent` / `AXUIElement` / `ScreenCapture` / `screencapture` / `osascript` / swift helper 呼出の grep 実測。

## 分類

| 分類 | 意味 |
| --- | --- |
| `native-input` | AX / CGEvent / HID / pasteboard / ScreenCapture 等、OS の native surface を直接叩く |
| `ae-bridge` | 製品 API / bridge protocol 経由で実 AE プロセスを起動・操作する（GUI 入力そのものではないが実機プロセスを生む） |
| `watcher` | 常駐・監視ループを持ち、条件成立時に実機操作へ遷移しうる |
| `local-only` | 実機に触れない（fake host・純粋ロジック・文書検査） |

認可状態: `unverified` = #636 契約下での route 記録・独立期限・containment が未証明。**全 `unverified` 入口は現時点で起動禁止**。

## scripts/poc/**（48 files — 実機 PoC 群）

| Path | 分類 | 備考 |
| --- | --- | --- |
| `native/axwalk.swift`, `native/drag.swift` | native-input | AX 走査・drag の生呼出 |
| `input/press-552.mjs`, `input/focus-yield.mjs` | native-input | CGEvent 系キー/フォーカス介入（#552 由来） |
| `drag/*.mjs`（6 files） | native-input | drag/drop 系。`focus-yield` は watcher 的性質 |
| `menu/*.mjs`（6 files） | native-input | menu invoke/observe/pointer/channel。`invoke-gated` は gate 実験跡 |
| `panel/*.mjs`（4 files） | native-input | AX vehicle / mutation / verify |
| `timeline/*.mjs`（10 files） | ae-bridge + native-input 混在 | scrub/keyboard/sky/ruler 等。`sky.mjs` は SkyLight 系の疑い、個別確認要 |
| `session/*.mjs`（5 files） | ae-bridge | boot-attribution / bootstrap-495 / gui-attach / observation-494 / transport-498 |
| `workspace/*.mjs`（2 files） | ae-bridge | dock / switch |
| `dialog/*.mjs`（2 files） | native-input | readings（#462/#451 dialog perception 由来） |
| `evidence/*.mjs`（3 files） | ae-bridge + native-input | stills/overhead は capture 系 |
| `ops/*.mjs`（5 files） | ae-bridge + watcher 性 | supervision-322 / unknown-hold / ledger-durable / isolation-profile / windowops / visual-anchor |

## scripts/isolated-session/**（29 files — 分離 session 基盤）

| Path | 分類 | 備考 |
| --- | --- | --- |
| `run.mjs`, `runner-agent.mjs`, `dispatch.mjs` | watcher/orchestrator | session 起動の親経路。最重要の admission 適用点 |
| `ae-check.mjs` | ae-bridge（payload） | 実 AE を product API で起動する e2e payload。orchestrator 経由に加え直接起動も可能なため独自 route `isolated-session-ae-check`（unqualified）で `admitRouteOrBlock` を先頭に配置 — session-isolation check は第二の guard であり admission の代替ではない |
| `grant-check.mjs` | native-raw（payload） | TCC permission dialog を実際に raise する payload。直接起動を塞ぐため独自 route `isolated-session-grant-check`（unqualified）で admission。`grantCheck()` export は session-checks が import するため gate は `main()` のみ |
| `diagnostics/permission-probe.mjs` | native-input（観測） | TCC 状態を読むだけで変更しない。観測系のため gate 対象外 — ただし `grant-check` の request 経路は上記の通り gate 済み |
| `diagnostics/analyze-focus.mjs` | local-only | focus log の解析。ファイルを読むだけで OS/AE には触れない |
| `rules.mjs` | local-only | 分離 session の rule 定義 |
| `terminal-job.mjs` | orchestrator payload | terminal lane の in-session runner。run.mjs が shared root `probe/` へ publish し、独立 deadline watchdog を arm してから payload を detached spawn する（追記④）。self-contained — target uid が checkout を読めないため node builtin のみ |
| `diagnostics/containment-job.mjs` | diagnostic payload | containment qualification の scenario payload（facts/escape）。`containment-qualify.mjs` が probe/ へ publish して job として実行 |
| `diagnostics/containment-qualify.mjs` | qualification instrument | #636 containment の実測器。operator-run で route gate 対象外 — `runTerminal` を library として呼び実 launch chain を通して evidence JSON を生成（追記④） |
| `swift/hid/input-*.swift`（6 files） | native-input | mouse/drag/clipboard/post/sky/focus/source — 最も危険な層。`input-post` は `CGEventPostToPid`（ADR-0010 の配送車両） |
| `swift/display/*.swift`（6 files） | native-input（観測+一部操作） | screen-record / focus-watch(**watcher**) / list-windows / cursor-pos / window-ops / menu-ax / menu-frame |
| `swift/accessibility/*.swift`（4 files + sha256） | native-input | ax-host / ax-press / ax-prompt / ax-windows |
| `ax-grant.command`, `ax-verify.command` | native-input（人間操作） | .command 直実行経路 — **人間が test user の Terminal で手動実行する権限付与 tool であり、agent の debug 実行境界の対象外**（TCC dialog を人間へ委ねる設計）。agent がこれらを起動する経路は存在しない。helper source の symlink/owner/mode/hash 検査は script 内で fail-closed |

## scripts/verify, inprocess, probe（11 files）

| Path | 分類 | 備考 |
| --- | --- | --- |
| `verify/session-checks.mjs` | local-only（`npm test` の一部） | CI で常時実行。実機には触れない設計を維持すること |
| `verify/acceptance-metrics.js`, `consent-vectors.mjs`, `evidence-gate.js`, `guarantee-boundary.js` | local-only | 証跡・consent ベクトルの検査 |
| `inprocess/proof.mjs` + `proof-host.jsx` | ae-bridge | in-process dispatch の証明経路。実 AE が必要な lane は opt-in のはず — 要確認 |
| `probe/script-trust.mjs`, `probe/startup.mjs` | ae-bridge | AE 起動 probe。real-host 実行時は admission 必須 |

## CI / workflow 入口

| Path | 分類 | 備考 |
| --- | --- | --- |
| `.github/workflows/ci.yml` | local-only | `npm run check` 系 + `consumer-smoke` / `dispatcher-acceptance` / `packed-package` / `public-api` / `doc-snippets`。コメント上「real lane needs a human」「skip when no AE」で、real-host step は存在しない（実測: AE 非搭載 runner 前提） |
| `.github/workflows/release-gate.yml`, `publish.yml`, `github-packages.yml` | local-only | release/package 系。実機非依存 |

## 製品経由の実機入口（scripts/ 外）

- `src/` の製品 API（`AfterEffects.launch` 等）は consumer が呼ぶ正規経路であり、debug admission の対象は**開発・検証 scripts**側。被験製品が実入力を発行する場合は別途認可・資格化（#636 共通規約）。
- `docs/verification.md` 等の文書が real-host operator に貼らせる JSX probe は、文書上の手順であって自動入口ではないが、実施時は同一契約の対象。

## D03 admission 機構（実装済み・`src/admission/`）

棚卸し結果を機械可読な route record（`.config/debug-routes.json`）に落とし、launch 前の fail-closed 判定を `src/admission/` に実装した。3 層構成:

| Module | 責務 |
| --- | --- |
| `routes.ts` | route record の parse/検証と `admitRoute` — owner/scope/platform/backend version/qualification を照合し、未記録・不明・未資格は全て拒否 |
| `containment.ts` | 宣言された containment が当該 platform/backend で**強制可能か**を評価。macOS の process-group は setsid/launchd/XPC 脱出を封じないため host-native GUI では `unproven`（=BLOCKED） |
| `enforcer.ts` | in-process deadline enforcer — monotonic T/D、terminate/residual probe は caller 所有の effect として注入、target code から disarm/extend 不可。`settle()` は T のみ解除し D の残存証明は維持。late D は `deadline-violation`。**controller と同一 process のため controller death を生き残れない** — real-host attempt の唯一の deadline 機構には使えない |
| `watchdog.ts` + `scripts/deadline-watchdog.mjs` | **独立 deadline enforcer** — detached process として spawn され、自身の session を持つため caller/orchestrator の死亡後も T で owned population を terminate、D で residual を検証して verdict JSON を書く。pgid / cgroup-v2 subtree / spawn-file（起動前 arm、T/D は spawn 記録の `at` から計測）の 3 target mode、nonce による stale verdict 排除。POSIX のみ — win32 は `jobwatchdog.ts` の Job Object enforcer を使う |
| `jobwatchdog.ts` + `scripts/job-watchdog.ps1` + `scripts/job-launcher.ps1` | **win32 独立 enforcer + containment** — named Job Object（KILL_ON_JOB_CLOSE、breakaway 不許可）を target 起動前に作成し、suspended create → spawn record → `BasicProcessIdList` membership 確認 → `assigned` marker で launcher を resume、という atomic 境界で T/D を arm。`assigned` 未確認なら refuse。ae-farm #20 で Win11 実機 qualification 済みの機構の移植 |
| `scripts/prelaunch-gate.mjs` | cgroup-v2 route 用の pre-exec gate — `NODE_OPTIONS=--import` preload として target の第 1 命令を block し、armed marker + cgroup membership 確認後にのみ実行を許す。spawn-file mode と組み合わせて「T/D arm 前に target code が走る」窓を閉じる |
| `gate.ts` | `RouteGate` — record + containment + quarantine を束ねる admission 入口。residual `present`/`unknown` で quarantine、`reconcile()` まで再 admission 拒否 |

`.config/debug-routes.json` の現行 qualification は正直に記録している: `runner-fake-host` のみ `qualified`（OS process を生まない）。`ae-bridge-real-host` / `cua-driver-semantic` / `native-raw-poc` / `isolated-session-orchestrator` / `inprocess-proof` / `isolated-session-ae-check` / `isolated-session-grant-check` は全て `unqualified` で `blockedReason` 付き — このため `RouteGate.bundled()` は darwin 上の全 real-host route を launch 前に拒否する（`test/admission/routes.test.ts` が検証）。

fault fixtures は `test/admission/enforcer.test.ts`（無限 loop・hang した terminate・detached helper・controller death・remote disconnect・stalled evidence・deadline miss・setup 失敗・反復実行）、`test/admission/watchdog.test.ts`（実 process を使った独立 enforcer 検証: settle→completed、T で timeout-terminated、**controller death 後も T/D が発火**、detached-helper escape が group kill を生き残ることの実証、SIGTERM 無視への SIGKILL fallback、suspicious pgid 拒否、spawn-file の `at` 起点計測と nonce echo、spawn 記録欠落時の spawn-timeout verdict）、`test/admission/routes.test.ts`（未知 route・owner/platform/version 不一致・nested raw route・quarantine）で deterministic にカバー。

## D04 実機入口の境界接続（実施済み範囲）

実機へ遷移しうる orchestrator 3 本（`run.mjs` / `runner-agent.mjs` / `dispatch.mjs`）を `scripts/admission.mjs` 経由で `RouteGate` に接続した。helper は `dist/admission/` を動的 import し、gate が無い・record が未資格なら **fail-closed で拒否**する（`npm run build` が remedy）。実測: `node scripts/isolated-session/dispatch.mjs --uid 501 -- echo hi` は route の `blockedReason` を表示して exit 1 — 実作業前に BLOCKED されることを確認済み。配線は `test/admission/wiring.test.ts` が pin する。

`status` / `prune` 等の local-only inspect 経路は admission 対象外（実機に触れない）。`scripts/poc/**` の個別入口は `native-raw-poc` route（unqualified）で既に BLOCKED 状態 — 個別 route 分割と wrapper 適用は各 route の資格化とセットで行う。#603/#596/#552 由来の実機入口（`input/press-552.mjs`, `input/focus-yield.mjs`, `session/*`）はこの record の対象内にあり、qualified route が発行されるまで起動不可。

**2026-12-14 追記 — poc/probe 入口への admission 配線を実施**: 実機へ到達しうる `scripts/poc/**` 41 本全てと `scripts/probe/startup.mjs` の先頭で `admitRouteOrBlock` を呼び、route record 照合を launch/実入力の**前**に強制する（policy 上の BLOCKED から runtime refuse へ格上げ）。配線対象の選別は機構ベース — AE 起動・dist import・実入力 helper を持つ script のみ。`panel/extension.mjs` 等の local-only 5 本（file parse・extension source template）と `inprocess/proof.mjs`（file channel の prepare/ping のみ、AE 側起動は手動かつ script は process を生まない — fake AE を使う `test/driver/host/proof.test.ts` が実利用者）には適用しない。deny は `test/admission/poc-wiring.test.ts` が 13 入口を実 spawn して検証 — dist build 環境では `RouteAdmissionError: route "native-raw-poc" is unqualified` / `"ae-bridge-real-host" is unqualified` で exit 1、dist 無しでも fail-closed。

**2026-12-14 追記② — isolated-session payload の直接起動を gate**: `ae-check.mjs`（実 AE を product API で起動）と `grant-check.mjs`（実 TCC dialog を raise）は orchestrator 経由だけでなく直接起動も可能だったため、各々に独自 route record（`isolated-session-ae-check` / `isolated-session-grant-check`、共に unqualified）を発行し先頭で `admitRouteOrBlock` を呼ぶ。`grantCheck()` は session-checks が import するため gate は `main()` のみ。`diagnostics/permission-probe.mjs`（TCC 読取のみ）・`diagnostics/analyze-focus.mjs`（log 解析）・`rules.mjs`（lib）・`swift/**` helper（orchestrator payload 経由でのみ起動）・`ax-*.command`（人間が test user Terminal で手動実行する権限付与 tool — agent 実行境界の対象外、helper 検査は script 内 fail-closed）は gate 対象外として分類を確定。deny は `poc-wiring.test.ts` が両 script を実 spawn して検証。

**2026-12-14 追記③ — runner-agent の独立 deadline enforcer 配線**: `runner-agent.mjs` の `runJob` が job 実行の前に `spawnIndependentWatchdog`（`scripts/deadline-watchdog.mjs`、detached・自身の session）を spawn-file mode で arm し、child spawn 直後に `{pid, at}` を記録する。T/D は spawn instant から計測され、agent 死亡後も発火する。対象は child の process group — `spawn` + `detached` で child が group leader になる（**`execFile` は `detached` を適用しない**ことが実測で判明したため spawn へ移行; この defect は pgid が存在せず residual probe が常に "zero" を返す false-pass になり得た）。job 終了時に `settle()` → verdict を result の `deadline.watchdog` に記録し、verdict 不在は `null`（unknown、pass 扱いしない）。enforcer を arm できない場合は job を refuse（unbounded attempt は admit しない）。fixture: `test/admission/runner-agent-deadline.test.ts` が実 process で completed verdict と group kill + residual=zero + stray process 無しを検証。

**2026-12-15 追記④ — terminal substrate の OS-level T/D 配線と containment 計測器**: `run.mjs` の terminal lane は agent を経由せず Terminal.app 配下で `/bin/sh` を直接実行していたため、payload が hang しても controller の in-process deadline が待機を打ち切るだけで session 内の process は無制限に残った。`scripts/isolated-session/terminal-job.mjs`（shared root の `probe/` へ run.mjs が atomic publish する self-contained runner — target uid が checkout を読めないため node builtin のみ）を新設し、launcher を `node terminal-job.mjs` 経由に変更した。runner は `deadline-watchdog.mjs`（同じく probe/ へ publish）を spawn-file mode で child spawn 前に arm し、`detached` spawn の process group を T で kill、D で residual 検証する。DONE file の契約（uid/username/asid/onconsole/exit）は不変で `watchdog=<verdict>` を追加。enforcer を arm できない場合は job を実行しない（fail-closed）。controller の待機 deadline は job budget + settle margin（60s）に拡張 — payload 自体の bound は `timeoutMs` のまま。fixture: `test/isolated-session.check.mjs` が quick job の verdict 記録と `sleep 120` が T=2s で kill され residual=zero になることを実 process で検証。

containment の**実測**には `scripts/isolated-session/diagnostics/containment-qualify.mjs` を新設した。operator-run の計測器で（route gate の対象外 — qualified 判定の証拠を作る行為自体が pre-qualification であり、gate すると deadlock する）、`runTerminal` を library として呼び実際の launch chain（offstage → Terminal.app → terminal-job → watchdog）を通して 2 scenario を実行する: `facts`（session 帰属の baseline）と `escape`（group 内 sleeper + setsid-detached sleeper — pgid watchdog が見えない escape が **target uid の session 内に留まるか**を host-side pgrep と uid census で記録）。結果は verdict JSON・survivor pid・uid 帰属を含む evidence JSON として `docs/evidence/` へ出力する。実行には test user の GUI session（fast user switch login）が前提 — 現時点では未ログインのため **NOT_RUN**。

**2026-12-15 追記⑤ — persistence audit（pgid watchdog が見えない escape の計測）**: deadline enforcer は process group を T で kill するが、payload が `launchctl bootstrap`・LaunchAgent・crontab を登録すれば launchd が kill 後・logout 後・reboot 後に復活させる — T/D 契約がカバーしない containment escape。`rules.mjs` に `sessionPersistenceSnapshot`/`diffSessionPersistence` を追加し、in-session runner（`runner-agent.mjs` native lane、`terminal-job.mjs` terminal lane — self-contained 制約のため同一ロジックを inline 複製）が payload spawn 前と settle 後に launchd service labels・`~/Library/LaunchAgents`・crontab を snapshot/diff する。発見は「window 中に出現」として正直に記録（payload 帰属の証明でも retroactive kill でもない）: runner-agent は result の `containment.persisted`、terminal-job は DONE の `persisted=N` + `probe/<id>.persisted.json`、`run.mjs` は >0 で stderr WARNING。unreadable surface は null のまま — 「clean」とは読まない。

**残存**: route の `qualified` 化はこの計測+persistence audit evidence + AE payload 自身の route（`isolated-session-ae-check` 等）の個別資格化が前提。win32 Job Object の launch path 配線は未実施（Windows debug entrypoint 未存在）。

**NOT_RUN（正直な記録）**: 実機での reconnect/復旧シナリオ実施、qualified route による実 launch、containment の実測証明は未実施。独立 deadline enforcer（`deadline-watchdog.mjs`）は実装済みで controller-death を含む fault fixtures が green、runner-agent の native substrate には job 単位で配線済み（追記③）だが、real-host attempt に必要な**非逸脱 containment**（macOS では qualified-isolated-executor 相当）は依然 `unproven`。qualified な real-host route が存在しないため launch 経路自体が fail-closed で閉じている。

## D02 残作業

1. ~~各 `unverified` 入口に route record を発行する admission 機構（D03）を実装し、未記録の native 呼出を fail-closed で拒否する。~~ → `src/admission/` + `.config/debug-routes.json` で実装済み。orchestrator 3 本の gate 配線は D04 節の通り実施済み。`scripts/poc/**` 41 本 + `scripts/probe/startup.mjs` への wrapper 適用も実施済み（2026-12-14 追記）— 残りは各 route の個別資格化。
2. ~~`watcher`/`orchestrator` 系の現存稼働を実測し、owned のみ停止。~~ → 2026-12-13 実測: `isolated-session/*`, `runner-agent.mjs`, `dispatch.mjs`, `ops/supervision-*`, `focus-watch` に一致する process は 0 件（`ps aux` 全件走査）。停止対象なし。
3. `.command` 直実行経路と `scripts/poc/**` の扱いを決める: 証跡保存のため残すなら admission wrapper 必須、不要なら撤去または `docs/` への退避を検討。
4. `inprocess/proof.mjs` / `probe/*.mjs` の実機依存を確認: `probe/startup.mjs` は AE launch を行うため admission 配線済み。`inprocess/proof.mjs` は file channel のみで process を生まず、fake AE test が利用者のため配線対象外と判断（route record は `unqualified` のまま — AE 側到達性が証明されるまで）。`probe/script-trust.mjs` は plist 読取のみで実機非依存。
