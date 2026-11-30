# PoC-B — bootstrap・初回投入・vmmap tri-state の限界（issue #495）

Parent: #337 / gate: #492 / spec: `specs/resilient-operation-control/{spec,plan}.md` §2 PoC-B・FR-01/05・§3.3
Probe: `scripts/poc-bootstrap-495.mjs`（real-host 実験。shipped feature ではない）

Verification level: **verified on real host**（4 launch、全て実機 AE で観測）

## 環境

- macOS arm64、console user uid 501（probe は Background session から `launchctl asuser 501` で Aqua session へ投入 — `runInSession` と同じ経路）
- Adobe After Effects 2027 = 27.0.x（build 78）、Adobe After Effects 2026 = 26.5.x、`/Applications` 配下
- 実行時点で対象 install の AfterFX process は 0（probe は起動前に refuse する設計）
- host prefs: `Pref_SCRIPTING_FILE_NETWORK_SECURITY = "1"`（26.5/27.0 とも file/network I/O 許可済み）

## 方法

各 run で `open <app>` → pid 出現を `ps` で検出 → 250ms 周期で
`vmmap`（`probeMacScriptingPlugin`、製品と同一 probe）と WindowServer
census（`windowServerCensus`、製品と同一経路）を観測し、`DoScriptFile`
を製品と同一の AppleScript 形（`MAC_DO_SCRIPT_FILE`、osascript 経由）で
3 回投入した:

- **early**: `open` 発行から ~0.5s 以降の最初の機会（run1 のみ旧条件:
  window 出現または 3s 経過、実発火 4.7s）— vmmap 未 loaded の状態での
  「boot 中」投入
- **at-map**: vmmap が 2 連続 `loaded` を返した直後 — 製品 `awaitScriptable`
  gate が開くのと同じ時点
- **settled**: at-map の ~5s 後

probe jsx は marker file を書くだけの無害 script（`/tmp/poc495/staging/`、
run 間で使い回し）。終了は Apple Event `quit`、残留時のみ SIGTERM→SIGKILL
（自起動 pid のみ、pid+開始時刻を記録済み）。

## 結果（全 4 run、時刻は `open` 発行からの ms）

| event | 2027-r1 | 2026-r1 | 2027-r2 | 2026-r2 |
|---|---|---|---|---|
| pid 出現 | 150 | 80 | 71 | 145 |
| early probe 発火 | 4658 | 1496 | 1674 | 2600 |
| early probe 完了 | 10199 | 7475 | 7564 | 7972 |
| first window (census) | 10548 | 8717 | 7926 | 8687 |
| first vmmap `loaded` | 12961 | 11239 | 9596 | 10559 |
| at-map probe 完了 | 15138 | 13807 | 12219 | 12897 |
| settled probe 完了 | 26445 | 21731 | 18239 | 17843 |
| quit → 消滅 | 27907 | 22848 | 19407 | 18855 |

全 probe が `code 0`・stderr 空・script 実実行（marker 書込）。
**-1708（script trust refusal）・「Scripting plugin is not installed」・
timeout は 1 件も観測されなかった。** 全 run で AE は `quit` Apple Event
に ~1s で応答して正常終了（dirty prompt・modal なし）。

## 判定に効く観測

1. **vmmap `loaded` は実 capability より 2〜5s 遅れる保守的 signal**。
   4/4 run で、early probe の script は first vmmap-loaded より前に実行
   完了している（完了 7475–10199ms vs loaded 9596–12961ms）。
   `awaitScriptable` gate はこの host では必要量より ~2–5s 長く待つ。
   安全側だが、readiness 時間にそのまま乗る（PoC-D の性能論点）。

2. **boot 中の DoScriptFile は Apple Event queue で自然に同期される**。
   early probe は発火から ~5.4–6.0s AE 内で block されてから実行された
   （osascript elapsed 5.4–6.0s）。つまり「handler 未登録で失敗」ではなく
   「handler 登録まで待機して成功」。#485 が防いだ race の実際の failure
   mode（plugin 未搭載・真の未登録）は本 host の warm 状態では再現しない。

3. **初回投入の前提は独立証拠なしに Apple Event 自体が保証する**。
   pid（~0.1s）→ script 実行（~7–10s）→ window（~8–10s）→ vmmap loaded
   （~10–13s）の順で、GUI 観測・vmmap は transport readiness の**後**に
   揃う。spec FR-05「GUI 不要操作に window 出現を要求しない」と整合。
   in-AE startup script / ready-file handshake 等の Pivot 候補は
   **不要**（少なくともこの host・これら install では）。

4. **script trust は新規 folder でも prompt なし**。
   `/tmp/poc495/staging/` は run ごとに新規でなく同一だが、少なくとも
   この場所からの DoScriptFile は 4 launch × 3 probe = 12 回全て
   -1708 なしで受理された。承認粒度・記録先は未解明（#125 の論点の
   まま。本 PoC は「少なくとも /tmp 直下の staging folder は prompt
   なく受理される」ことだけを事実として記録する）。

## Go / No-Go / Pivot（plan §2 PoC-B）

- **Go（維持）**: bootstrap→初回投入は循環なく到達し、初回投入の前提を
  独立した追加証拠なしに満たせる（Apple Event queue が同期を提供）。
  現行 `awaitScriptable`（vmmap tri-state）は安全側の保守 gate として
  有効 — 「map = handler 登録完了」の単独証明ではない点は spec §3.3 の
  指摘どおりだが、実害は観測 lag（~2–5s の過剰待機）のみ。
- **Pivot 不要**: startup script / dispatcher 事前 activation /
  native-channel 初期化 signal / ready-file handshake の導入負担を
  掛ける根拠は本実験では得られなかった。
- **残る不明点（正直な記録）**:
  - plugin が真に未搭載/未登録の環境（#485 の元の失敗条件）では
    early DoScriptFile が "plugin not installed" で失敗しうる —
    本 host では再現不能。gate 撤去はしない。
  - warm cache 条件のみ。cold boot（再起動直後初回 launch）・
    plugin 初回 load の分散は未測定。
  - -1708 が出ない理由（trust 記録の粒度・場所）は未解明。
  - `firstLoadedAtMs` の result.json 値は poll 反復開始時刻を持つため
    first-window と同値になる計装上の粗さあり（正確な順序は
    timeline の各 event 時刻で読むこと）。

## 証跡

- `ae2027-run1/` `ae2026-run1/` `ae2027-run2/` `ae2026-run2/`:
  各 `result.json`（全 timeline + probe 結果）、`marker.txt`（AE が
  script を実行した証拠: `version=… build=…`）、`do-script-file.applescript`
- probe script: `scripts/poc-bootstrap-495.mjs`
- `/tmp/poc495/` の生データは揮発性。repo 側は本 dir の写しが正本。
