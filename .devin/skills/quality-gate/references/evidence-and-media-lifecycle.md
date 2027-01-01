# Evidence Lifecycle & Durable Media Asset Contract

このリファレンスは [`quality-gate`](../SKILL.md) の Release gate および [`github-delivery`](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/SKILL.md) の Release integration から参照される、**一時証跡の棚卸し（GC）** と **恒久メディアアセット契約** の詳細ルールである。

## 1. 証跡・検証物の3層ライフサイクル

「Git 正本」は、作業中に生成した一時検証物を永遠にリポジトリへ残す意味ではない。証跡・検証物は生成時点で寿命を3層に分類し、保存側（write）と回収側（prune）を対にして運用する。

| 層 | 対象例 | 配置先 | 回収タイミング |
| --- | --- | --- | --- |
| **Ephemeral（一時）** | 単発検証スクリプト、生ログ、JSON ダンプ、作業中スクリーンショット | `.tmp/runs/<attempt-id>/`（`.gitignore` 管理）、PR コメント、CI Artifact | 作業終了時・run 終了時に破棄。Git へコミットしない |
| **Release-scoped（リリース限定）** | スプリント統合検証用スクリプト、中間 evidence、リリース確認用レポート | 明示的な一時検証パス（例: `verification/` 等） | **`release-x-y-z -> main` リリース前ゲートで棚卸し・削除** |
| **Durable（恒久）** | 研究・実験の再現データ、ADR の根拠データ、継続実行する回帰テスト／フィクスチャ | 正規ディレクトリ（`docs/research/`、`docs/adr/`、`tests/` 等） | 恒久保持（所有者と再実行・維持条件を明記） |

- 一時ファイル配置の基本契約は [`temporary-artifacts.md`](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/references/temporary-artifacts.md) に従う。
- 研究・評価プロジェクト等で再現データや実験証跡を残すこと自体に価値がある場合は、一律削除せず **Durable 層へ明示的に昇格** し、配置先と保持理由を揃える。

## 2. リリース前クリーンアップ（棚卸し）ゲート

`release-x-y-z -> main` のリリース候補 freeze 時（release gate 実行時）に、次を必須チェックとして実施する。

1. `git diff --name-status main...release-x-y-z` でリリース差分に含まれる新規・変更ファイルを一覧する。
2. 一時検証スクリプト、アドホックな `evidence/`・`verification/`・`logs/`・スクリーンショット・生 JSON ダンプが紛れ込んでいないか確認する。
3. 該当ファイルごとに次のいずれかで処理する：
   - **削除**: リリース後に再現・回帰の役割を持たない一時証跡・単発検証スクリプトは、リリース PR マージ前に削除する。
   - **Durable 昇格**: 研究再現データや継続回帰テストとして残すべきものは、正規ディレクトリへ移し、保持理由とメンテナ責務を明確にする。

## 3. 恒久メディアアセット契約（画像・動画）

ドキュメント・UI デモ・README 等でリポジトリに恒久保持するメディアアセットは、一時証跡と物理的に分離して管理する。

- **配置**: 恒久アセットは `assets/` または `docs/assets/` 等の専用ディレクトリに置き、一時検証物と混在させない。
- **静止画フォーマット**:
  - 既定は **`.webp`**（写真・UI キャプチャ等）または **`.svg`**（図版・アイコン）。`.avif` も許容する。
  - **`.png` / `.bmp` / `.tiff` / `.gif` は既定で拒否** する。ピクセル完全一致が必要なゴールデンテスト／スナップショット比較など可逆圧縮が必須の用途のみ、`.config/media-exceptions.json` に理由つきで明示許可する。
- **動画フォーマット**:
  - インタラクションや遷移など動きで見せる方が適切な UI デモ等では **`.mp4` / `.webm`** を明示的に許容する。
- **サイズ上限（既定）**:
  - 静止画: **512 KiB** 以下
  - 動画: **5 MiB** 以下
  - 上限を超えるメディアは Git 履歴を肥大化させるため、圧縮・解像度調整を行うか、GitHub Release Asset または外部オブジェクトストレージへ逃がす。
- **機械的強制**:
  - ルールを文書だけに留めず、[`checks/gates/media-assets.mts`](https://github.com/rebuildup/aude-skills/blob/main/checks/gates/media-assets.mts)（または同等の project-local ゲート）を CI / PR チェックへ組み込み、許可外の `.png` 追加やサイズ超過メディアを fail-closed で拒否する。
  - 例外設定ファイル `.config/media-exceptions.json` の最小スキーマ：

```json
{
  "maxImageBytes": 524288,
  "maxVideoBytes": 5242880,
  "exceptions": [
    {
      "prefix": "tests/fixtures/golden/",
      "reason": "Lossless pixel-exact golden test fixtures require PNG"
    }
  ]
}
```
