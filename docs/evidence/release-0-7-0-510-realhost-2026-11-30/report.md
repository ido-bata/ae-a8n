# #510 real-host evidence — AE 2027 launch 復旧と modal ladder（2026-11-30）

対象: `release-0-7-0`、IMPL-4 (#510) の real-host acceptance。
環境: macOS、AE 2027 (`27.0x78` build 78)、console session (uid 501, rebui)。
ユーザーの AE 2026 (pid 29327) は非干渉で稼働継続。

## 1. 根本原因: stale Startup dispatcher が全 AE 2027 launch を阻害していた

症状: #510 の launch-side modal relaunch slice 以降、fresh owned launch が
全て readiness timeout → `modal-blocked` → terminate → 同じ modal の繰り返し。
476×254 の dialog「After Effects 行 10 のスクリプトを実行できません。
ファイルまたはフォルダが存在しません」OCR 済み。

根本原因（実測で確定）:

- `~/Library/Preferences/Adobe/After Effects/27.0/Scripts/Startup/a8n-dispatcher.jsx`
  が PoC (#498) により `/tmp/poc498/channel` 向けに設置されていた
  （`artifacts/stale-a8n-dispatcher.jsx.txt`）。`/tmp/poc498` は消滅。
- AE 27.0 は起動時 `ScriptingPlugin::ProcessStartupDir` が per-user
  `Scripts/Startup` を実行し、10 行目の `$.evalFile` が file-not-found で
  `U_ReportError → Messagebox` に到達し main thread がブロック
  （`artifacts/pid81258-mainthread-stack.txt` — pid 81258 の sample）。
- SIGTERM 無視・AppleScript quit が `-128` で cancel・AX window 列挙不安定、
  という観測と一致。AE 2027 ではさらに `EvalScriptViaNativeES` 内の
  signal handler → `AutomaticallySaveAndNotifyUser` →
  「リカバリプロジェクトを生成」dialog（`~/Documents/After Effects
  Crash_93.aep` 21:19 生成を CGWindowList で確認）まで観測した。

これは ae-a8n 自身の生成物が原因であり、環境問題ではなかった。

## 2. 修正: #520 / PR #521（merged `45a1ab2`）

`dispatcherActivationScript()` が `File.exists` 確認後のみ `$.evalFile`
するよう変更。dead channel では silent skip。host file が存在する場合の
エラー（"already active" 拒否・実バグ）は従来通り伝播。
`test/dispatcher-activation.test.ts` に stale Startup install の
regression test 追加。`mise run check` green（2778 tests）。

実機側の stale file は product の uninstall 意味論と同じく手動除去済み。

## 3. 実機結果（修正後）

### 3.1 Owned launch → readiness → close: verified on real host

`a8n-probe-launch3.mjs`（public `AfterEffects.launch`）:

```
LAUNCH_OK { version: '27.0x78', build: '78' }
```

AE 2027 で初めて owned launch・readiness probe・`ae.close()` が完走。
close 後 AE 2027 main process は消滅（helper のみ一時残留）。
証跡: `artifacts/launch-trace.jsonl`, `artifacts/launch-supervision.json`。

### 3.2 Runtime modal ladder: 検出・拒否・事後照合は verified、押下は設計通り refused

`a8n-modal-ladder.mjs`: launch → `ae.showModalDialog("a8n modal-ladder
real-host proof #510")`（host 側 `ui.alert`）。

- `ui.alert` は 15s timeout で typed error（`runtime.timeout.unresponsive`）。
- recovery evidence（`artifacts/recovery-*.evidence.json`）:
  `recovered: false`, `outcome: "refused"` —
  **console session (uid 501) は「ユーザーが見ている画面」なので GUI 回復を
  設計上 refuse**（cursor/focus を奪わない）。isolated session が必要、
  という契約が実機で正しく fail-closed した。
- dialog は `ae-a8n:` marker 付きで host が生成したもの。手動で OK を
  AXPress したところ host 側 script は完走し
  `{"ok":true,"dismissed":true,"message":"ae-a8n: a8n modal-ladder real-host
  proof #510"}`（`artifacts/196fb682-*.result.json`、durationMs 191496
  = modal が開いていた全時間 request が生きていたことの証明）。
- その後 `ae.info()` 相当の正常終了・`osascript quit` で clean 終了。

## UNVERIFIED / 残 blocker

- **GUI 押下を伴う自律 modal recovery の実機 positive proof は未取得**:
  console session では契約上 refuse されるため、isolated session
  （`test` user, uid 502）の GUI login が必要。現状 `test` user は存在するが
  GUI domain なし（`ae-a8n test/setup --user` が要求）。**human action:
  test user への fast user switch / login が必要**。
- launch-side modal relaunch ladder（#519 実装）の実機発火は、modal が
  出る環境が本件修正で解消したため未観測。fake/contract test で担保。
- isolation-profile 境界の real-host 証拠も同じ helper session 待ち。
