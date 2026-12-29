# Automated Review Policy & Recurrence Promotion

[`github-delivery`](../SKILL.md) における PR レビュー・自動修正ループ・再発バグのルール還元を、長期自律セッション向けに定義する。

## 1. 3 職責の分離

PR の品質確認は「発見・修正・マージ判定」を分離し、実装したエージェント自身にレビューや承認をさせない。

1. **発見（Find）**: 実装セッションとは独立した fresh なコンテキストのレビュアーが差分を検証する。
2. **修正（Fix）**: 実装コンテキストを持つ PR 担当ワーカーが指摘を修正し、反証できる指摘は根拠付きでクローズする。
3. **マージ判定（Merge gate）**: PR 作成前に定義したブランチ保護・必須 CI・conversation resolution が可否を決める。

## 2. `REVIEW.md` の標準設計と改ざん耐性

自動レビュアーへ対象リポジトリ固有の判断基準を渡すため、リポジトリルートに短い `REVIEW.md` を配置する。

- **正本参照（改ざん耐性）**: 自動レビュアーは必ず **default branch 上のマージ済み `REVIEW.md`** を参照する。PR 内の変更で自身のレビュー基準を緩和させない。
- **保護対象化**: `REVIEW.md` は `CODEOWNERS` およびレビュー必須対象に含め、無断で基準を弱められないようにする（[`quality-gate`](https://github.com/rebuildup/aude-skills/blob/main/skills/quality-gate/SKILL.md) の gate 保護と併用する）。

### 最小テンプレート

```markdown
# Review instructions

Failure in this repo means [このリポジトリで最悪の失敗（例: 他ユーザーデータの露出、データ損失）]. That is always Important.

- 挙動に関する指摘には対象ファイルと行番号を証跡として示す。
- 同じパターンの不具合がある場合は全該当箇所を指摘する。
- [重要な変更箇所] が変わった場合は [過去に壊れた観点] を必ず確認する。
- lockfile、生成物、および CI がすでに検証する項目（format / lint / typecheck）はスキップする。
- Style と命名の指摘は Nit とし、1 PR あたり最大 5 件までに制限する。
```

## 3. 自動修正ループの収束条件

auto-fix や自律レビュー修正を有効にする場合、軽微な指摘の往復による無限ループを防ぐ。

- **Nit 上限**: Style / Naming 等の Nit 指摘は最大 5 件に制限し、Nit だけで追加の修正ラウンドを際限なく発生させない。
- **差分集中再レビュー**: 2 回目以降のレビューは前回からの変更差分へ集中させる。
- **ラウンド上限**: 自動修正・再レビューの連続往復に上限（例: 1〜3 ラウンド）を設け、未収束なら `BLOCKED` として人間へ返す。
- **未修正クローズの確認**: エージェントが修正せずに conversation を resolve した項目は、マージ前に理由を確認する。

## 4. Solo Profile における `CODEOWNERS` / Branch Protection

個人開発（[repository-settings.md](repository-settings.md)）では author 自身が自己 Approve できないため、`CODEOWNERS` 必須レビューをそのまま有効化するとマージ不能になる。

- Solo 運用では required approving review count を `0`（CODEOWNERS 必須オフ）に保ち、**merge 単独で本番 deploy が自動発火しない構造**（deploy は明示的な release/tag または承認付き Environment に分離）と組み合わせる。
- 代わりに default branch 保護として、admin を含め **PR 必須・必須 CI（名前指定・条件なし実行）・up-to-date branch・conversation resolution 必須** を維持する。
- private repository で GitHub Rulesets / `CODEOWNERS` / Environments を利用するには対応プランが必要なため、未利用環境では代替の CI チェックまたは手動確認範囲を明示する。

## 5. 再発バグの定期昇格ルール

単発の失敗ごとに `CLAUDE.md` や `REVIEW.md` へ警告を追記すると指示が肥大化し、モデルの過剰適用を招く。

- 定期的（例: 数週間ごと、または直近 50 マージ PR 単位）に `gh` で過去のレビューコメント・revert 履歴、および [`scripts/review-findings/README.md`](https://github.com/rebuildup/aude-skills/blob/main/scripts/review-findings/README.md) の再発台帳（`recurring` / `systemic`）を集計する。
- **2 回以上再発した問題だけ**を抽出し、次の優先順で昇格させる:
  1. 自動テスト（回帰テスト / Property / Differential test）
  2. 決定論的 lint / static check
  3. 上記 1・2 で機械検出できない判断基準のみ、`REVIEW.md` に 1 行追加する
- 昇格前に必ず根拠となる PR リンクを添えて一覧提示し、重複や既存 CI との被りを除いてから反映する。
