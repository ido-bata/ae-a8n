# Verify clone — ユーザー AE に触れない専用検証ホスト（macOS）

同一ユーザーの console session 内で、インストールディレクトリだけを分けた
After Effects の複製を「検証専用ホスト」として使う手順。ユーザーが使っている
After Effects（任意の version・複数同時起動を含む）には一切触れず、
`AfterEffects.launch({ installDir })` で owned session を確立できる。

これは **完全な isolation ではない**。`~/Library/Preferences/Adobe/
After Effects/<version>/`（環境設定・crash flag・`Scripts/Startup`）は
version 単位で共有される。GUI press を伴う自律復旧の証明には別 OS
ユーザーの GUI session（[isolated-testing.md](isolated-testing.md)）が必要。
この clone がカバーするのは execution-contract・consumer・launch/recovery
系の real-host 検証である。

## 構成（実証済み recipe）

```sh
VERIFY="$HOME/.ae-a8n-verify/Adobe After Effects 2027"
mkdir -p "$VERIFY"

# .app は署名を保持したままコピーする。**codesign は一切実行しない**
ditto "/Applications/Adobe After Effects 2027/Adobe After Effects 2027.app" \
      "$VERIFY/Adobe After Effects 2027.app"

# sibling dirs は完全コピー（Plug-ins 欠落は起動時 fatal、Scripts/Presets も同様）
cp -R "/Applications/Adobe After Effects 2027/Plug-ins" \
      "/Applications/Adobe After Effects 2027/Scripts" \
      "/Applications/Adobe After Effects 2027/Presets" \
      "$VERIFY/"
```

### 署名について（重要）

**再署名は禁止。** ad-hoc 再署名（entitlements の有無・bundle id 変更を
含む）は署名 identity を変え、AppleEvent / script trust の consent を
無効化する。症状は `app.info` readiness の永久 timeout と `DoScriptFile`
無応答。原本署名のままなら designated requirement がユーザーの AE と同一で、
既存の automation consent がそのまま有効になる。

`CFBundleIdentifier` の変更も不可 — script engine が起動しなくなる
（#330 の実測）。

## 起動時 modal の自律 dismiss

clone は crash flag・初回 dialog で modal-blocked になり得る。AE は AX
window を vend しないため AX 列挙では dialog を掴めないが、次の組合せで
自動化できる:

- window 列挙: `CGWindowListCopyWindowInfo`（pid + layer で識別。
  `screencapture -l<windowID>` で個別 window を画像化、tesseract 等で OCR）
- dismiss: `NSRunningApplication.activate` で最前面化 →
  `osascript -e 'tell application "System Events" to keystroke return'`
  （「続行」等の default button が押せる）
- crash flag: `defaults delete "com.Adobe.After Effects.<ver>" CrashOccurred`

## 使い方

```ts
import { AfterEffects } from "@ido-bata/ae-a8n";

const ae = await AfterEffects.launch({
  installDir: `${process.env.HOME}/.ae-a8n-verify/Adobe After Effects 2027`,
  readinessTimeoutMs: 120_000,
});
// 通常の公開経路でそのまま使える。close() は attached session では host を
// 残し、owned session では quit する（ownership semantics 通り）。
```

macOS の process census は install の executable + uid に scope されるため、
ユーザーの `/Applications` 側 AE とは別 instance として識別される。

## 既知の限界

- **#330 bundle-confused AX listing**: 同じ bundle id の AE が複数
  instance で動くと、AX window 列挙が他 instance の window を混入させ、
  `panel.*` 等の GUI mutation は pid 帰属 "owned" を証明できず refuse
  される（fail-closed で正しい）。GUI mutation の real-host 証明には
  foreign same-id instance がいない環境が必要。
- prefs 共有のため、clone の crash は version 単位の crash flag を立て、
  ユーザーの同 version AE の次回起動に crash-repair dialog を出し得る
  （`CrashOccurred` の除去で回避可能だが、共有であることは変わらない）。
- `Scripts/Startup`（prefs 側）は両 instance が読む。app 側
  `<install>/Scripts/Startup/` はその install だけが実行する — clone
  限定の起動 script を仕込む検証はこちらを使う。
