# Harness Enforcement & Gate Protection

[`quality-gate`](../SKILL.md) の「候補自身が gate を変更・迂回できるなら独立強制は未成立」という原則を、長期自律セッションのハーネス層・CI 層へ接続するための実践規約である。

## 1. Provider 非依存の原則

Skill 本体が所有するのは「何が強制されていなければならないか」という不変条件であり、特定ハーネスの設定形式ではない。Claude Code 固有の `settings.json` や Stop hook 実装は adapter / template 層（[claude-stop-hook](https://github.com/rebuildup/aude-skills/blob/main/templates/quality/claude-hooks/README.md)）へ分離する。

## 2. Gate 改ざん防止と多層強制

プロンプト上の「〜するな」「必ず〜せよ」は compaction やモデル判断で迂回され得るため、破られてはならない制約は決定論的な強制層へ移す。

### 受け入れテストの先行確定と保護

1. 非自明な変更や移行では、実装前に外部視点の受け入れテスト（E2E・Property・Differential）を作成し、人間がレビューして commit する。
2. 既存挙動の維持が要件となる移行・リファクタリングでは、現行実装へ生成入力を通して基準出力を保存し、新実装と差分比較する **Differential test** を優先検討する（[`correctness-assurance`](https://github.com/rebuildup/aude-skills/blob/main/skills/correctness-assurance/SKILL.md) の不変条件保証と併用する）。
3. 受け入れテスト確定後、ハーネス側でテスト・hook・検証スクリプトへの変更を拒否する（例: `Edit(/tests/acceptance/**)`、`Edit(/.claude/hooks/**)`、`Edit(/.claude/settings*.json)`、`Edit(/scripts/check.sh)`）。
4. クラウドセッション等ではスクリプト経由でテストが書き換えられる余地が残るため、マージ直前に受け入れテスト配下の `git diff` を基準 commit と照合する。

### GitHub 側の最終防衛線

ハーネス設定は実行形態によって読み込まれない場合があるため、最終ゲートは必ず CI とブランチ保護で閉じる。

- **保護対象ファイル（`CODEOWNERS` / 変更監査対象）**: `.github/`、`.claude/`、`scripts/check.sh`、`tests/acceptance/`、`package.json`、`tsconfig.json`、`REVIEW.md` など「何が PASS かを決めるファイル」を明示管理する。solo 運用での approval 0 との整合は [repository-settings](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/references/repository-settings.md) に従う。
- **必須チェックの条件なし実行**: GitHub Actions の required check に `if:` 条件を付けない（skipped job は GitHub 上で passed 扱いとなるため、[gate-honesty](gate-honesty.md) に反する）。
- **Deploy 鍵の隔離**: PR 実行時に参照される CI へ本番 deploy secret を渡さず、default branch 限定の GitHub Environment へ隔離する。

## 3. 実アプリ検証スキル（`verify`）の位置づけ

単体・結合テストだけでは「テストは通るが利用導線が壊れている」状態を見逃すため、プロジェクト固有の実起動検証手順を `.claude/skills/verify/SKILL.md` 等へ分離してよい。

- fresh clone・画面なし（headless）・テストデータのみで動作する手順とコマンドを記す（GUI/headless 経路の選定と非干渉要件は [`debug-execution`](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md) に従う）。
- 毎回「変更箇所の正常系」と「失敗すべき異常系」の両方を踏み、実出力またはスクリーンショットを証跡として残す。
- ただし `verify` スキル自体は指示ベースであり単独では強制力を持たない。必ず hook または CI の決定論的ゲートと併用する。

## 4. Stop Hook 契約（Claude Code Adapter）

Claude Code の `Stop` hook で検証スクリプトを差し戻しゲートとして使う場合は、以下の仕様差に注意する。参照実装は [claude-stop-hook](https://github.com/rebuildup/aude-skills/blob/main/templates/quality/claude-hooks/README.md) に置く。

| 終了コード | ハーネス側の挙動 |
| --- | --- |
| `0` | 検証通過としてセッション停止を許可する |
| `2` | 検証失敗として停止を拒否し、stderr の内容をモデルへ返して修正へ差し戻す |
| `1` その他 | hook 自体の故障とみなされ、修正へ差し戻さずセッションが終了する |

### 必須の安全策

- **終了コード変換**: 通常のテストランナーは失敗時に `exit 1` を返すため、hook 側で明示的に `exit 2` へ変換し、失敗ログを stderr へ出力する。
- **空 stdout 誤認の回避**: stdout が空かつ stderr に `no such file` が含まれるとスクリプト不在と誤認されるため、差し戻し時は stdout へ短い失敗メッセージ（例: `Checks failed`）を出力してから `exit 2` する。
- **ローカル sandbox 境界の保護**: ローカル環境の hooks は OS sandbox の外で実行される（[`sandbox-runtime`](https://github.com/rebuildup/aude-skills/blob/main/skills/sandbox-runtime/SKILL.md) の隔離境界外）。ローカルで未検証依存を含むテストを hook から直接回さないよう、`CLAUDE_CODE_REMOTE=true` 等の隔離クラウド環境条件でガードする。
- **タイムアウトと責務分離**: Stop hook には実行時間上限（既定 10 分）があるため、hook から呼ぶ `scripts/check.sh` は高速な必須チェックに絞り、重い検証は CI へ逃がす。
- **上限打ち切りと [gate-honesty](gate-honesty.md) の整合**: 無限ループ防止のため連続失敗上限（例: 3 回）で `exit 0` へ抜ける場合でも、**PASS と誤認させてはならない**。`BLOCKED` 状態と未解決失敗の事実を `systemMessage` およびログへ明示し、PR の Ready 化や完了報告を禁じた上で、最終マージを CI で確実に阻止する。
