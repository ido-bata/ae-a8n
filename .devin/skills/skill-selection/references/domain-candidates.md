# Domain Candidates & Catalog Reference

このreferenceは [`skill-selection`](../SKILL.md) 本文から分離した領域別の優先候補ルール、lock hash仕様、[`candidates.tsv`](https://github.com/rebuildup/aude-skills/blob/main/catalog/candidates.tsv) 列定義である。

## 領域別の優先候補と責務分離

- **macOS native GUI (`macos-native-gui-driver`)**: 実 native app の動作確認・デバッグを行う project に限り公式 [cua-driver](https://github.com/trycua/cua/tree/main/libs/cua-driver/rust/Skills/cua-driver) を標準担当として選定。採用可能な driver release/channel と対応 Skill を照合し project-local に `--gitignore` 導入（オフライン要件時のみ `--copy`）、lock・参照を確認する。catalog の reviewed_rev は調査証跡。root contract の発火条件は「実 native GUI が必要」であり tool 名の指定は不要。実行認定・非干渉・hard timeout・入力承認は [debug-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md) が担当。Cua Driver は唯一の既定GUI操作経路、他手段は認定済みでも個別明示承認が必要。実機確認必須でも前面fallbackは禁止。未認定の操作は不可。Cua Spaces/Lume や非GUI project への一律導入はしない。

- **Web (`web-platform`)**: HTML/CSS・DOM・Web UI・client-side JSを扱うprojectは `web-platform` を初回判定し、`GoogleChrome/modern-web-guidance` を優先評価する。framework・デザイン・品質のSkillとは別担当。backend・infra・CLI専用には不要。上流の広いMANDATORY triggerを組織共通routerとして流用しない。例: `bunx skills add GoogleChrome/modern-web-guidance --skill modern-web-guidance --gitignore`（revision・license・ブラウザ対応方針を確認）。
- **Lean 4 (`lean4-proof` / [`mathlib-build`](https://github.com/leanprover/skills/blob/7d3da028/skills/mathlib-build/SKILL.md))**: Lean 4で定理・補題の証明を作成・修正する場合は `lean4-proof` を判定し、公式 `leanprover/skills` の [`lean-proof`](https://github.com/leanprover/skills/blob/7d3da028/skills/lean-proof/SKILL.md) を優先評価する。[`mathlib-build`](https://github.com/leanprover/skills/blob/7d3da028/skills/mathlib-build/SKILL.md) はMathlib本体をビルド・修正する場合に限定し、Mathlibを依存利用するだけのprojectには導入しない。保証対象とruntime modelの対応は引き続き [`correctness-assurance`](https://github.com/rebuildup/aude-skills/blob/main/skills/correctness-assurance/SKILL.md) が設計する。[`lean-proof`](https://github.com/leanprover/skills/blob/7d3da028/skills/lean-proof/SKILL.md) は作業中の `sorry` を認めているが、未解決の証明を完了扱いにしてはならない。
- **視覚・UI設計およびレビューの能力分離**:
  - `visual-design-foundation`: 配置前の上流設計基盤（仕様構造から独立した意味再構成・表現媒体選択・空間構成・実物探索。[`design-discipline`](https://github.com/rebuildup/design-skills/blob/v0.7.0/skills/design-discipline/SKILL.md) を `design-skills v0.7.0 (3d1480e7)` 公開版で `default` 採用。`design-skills#170`・`#205` Experiment 1A（`first-write` 交絡除去 2-0 および比例性検証）・`#209` 候補検証（`claude-sonnet-5-5-medium` 受動 0/1 → 早期ルーティング 2/2、GPT-6 盲検 `first-write` 4/4・`final` 勝利）と `project-init#129` の [`policy-evaluation`](https://github.com/rebuildup/aude-skills/blob/main/skills/policy-evaluation/SKILL.md) 4ケース実測・trigger 非衝突確認を通過。導入・更新は `bunx skills add rebuildup/design-skills --skill design-discipline --gitignore`（固定が必要な場合のみ `tree/<tag>` を指定）で行い、`skills-lock.json` の `computedHash` を検証する。2D視覚成果物・UIを新規設計または大きく再構成する該当projectにのみ導入し、未導入 repo へ dangling pointer を置かず、確定済みCSS修正や文章のみのtaskへ発火させない。時間軸成果物と独立人間評価は未実施であり、実証済み静止画2D/UIの適用条件とは分離記録する）
  - `visual-design`: 視覚方向・brief の固定と視覚制作（[`design-intent`](https://github.com/rebuildup/design-skills/blob/v0.6.0/skills/design-intent/SKILL.md)）
  - `visual-composition-audit`: 完成画面・ページ全体の構図原則監査（[`composition-review`](https://github.com/rebuildup/design-skills/blob/v0.6.0/skills/composition-review/SKILL.md)）
  - [`visual-review`](https://github.com/rebuildup/design-skills/blob/v0.7.0/skills/visual-review/SKILL.md): rendered screenshot の回帰・coherence・first-encounter レビュー（`design-skills v0.7.0 (3d1480e7)` で `#200` ハーネス連携と `#210` Experiment 1B Quality Floor 4層分離を公開済み。実project継続昇格trial待ちのため `watch` 維持。局所レビューと freeze 後包括レビューは [`quality-gate`](https://github.com/rebuildup/aude-skills/blob/main/skills/quality-gate/SKILL.md) の visual review handoff に従う）
  - `functional-ui-review`: Web / application UI で代表タスクの操作発見・情報優先順位・摩擦・一貫性・feedback / recovery を監査する能力
  - これら5能力を曖昧に統合しない。単にUIを変更しただけで毎ticketに全画面・大規模レビューや人間確認を追加せず、変更領域の局所レビューとRCの広い確認を区別する。
  - [`functional-aesthetics-review`](https://github.com/rebuildup/design-skills/blob/118efc77f/skills/functional-aesthetics-review/SKILL.md) は設計元が未release・実成果物trial未完了の間は `watch` に留め、`default` / 自動配布済み / 効果実証済みとして扱わない。上流の正式release / tagとtask-based real-artifact trialが揃った後に `reviewed_rev` と証跡を更新して `default` 昇格を検討する。既存の [`visual-review`](https://github.com/rebuildup/design-skills/blob/v0.7.0/skills/visual-review/SKILL.md) 等に同能力があると推定して置換しない。

## `skills-lock.json` の `computedHash` と検証

展開された外部Skillは直接編集せず、`.gitignore` 整合と `computedHash` 一致を維持する。

- **version 1**: `.git` と `node_modules` を除いた各fileの相対pathと中身を、pathの大文字小文字を区別しない順に連結したsha256。
- **version 2（skills CLI 1.9以降）**: CLIの `hashSkillFiles` と同じ byte-wise path sort・`path NUL length NUL content` framing・CRLF正規化（NUL byte を含む binary file は正規化せずそのまま hash）・`metadata.json`/cache dir（`.git`, `__pycache__`, `__pypackages__`）除外のsha256。commit SHA もlockへ記録され、`bunx skills install --frozen-lockfile` で復元・検証できる。
- aude-skillsの `checks/gates/skill-lock.mts` と同じ検査をprojectのquality gateに入れる。`--gitignore` 導入された未展開Skillは `.gitignore` 整合を、展開済みまたは `--copy` 導入されたSkillは `computedHash` を検証する。修正が必要なら正本へPRを出す。

## [`candidates.tsv`](https://github.com/rebuildup/aude-skills/blob/main/catalog/candidates.tsv) の列の値

- `status`: `default`（その能力の標準担当）、`alternative`（代替。併用しない）、`reference`（導入せず考え方のみ参照）、`watch`（評価・改善中）、`excluded`（導入しない）
- `review_depth`: `listed`（存在と説明のみ確認）、`skimmed`（主要部分を読んだ）、`read`（全体を読んだ）、`evaluated`（比較評価まで実施）
- `invocation`: `auto`（descriptionで自動起動）、`manual`（明示呼出しまたはroot contractからのpath指定）
- `skill` 列の `*` はpackage全体や複数Skillのまとめ記録を表し、`default` には使えない。

## aude-skills adoption

At initial work or resume, resolve the latest official non-draft, non-prerelease [GitHub Release](https://github.com/rebuildup/aude-skills/releases/latest) (or run `bunx skills check` to inspect upstream diffs), and verify the tag/ref and commit. If installed contents and lock prove the selected version is current, keep them; otherwise update or reinstall only required skills and transitive dependencies with `--gitignore` (falling back to `--copy` only in offline or network-restricted environments). Preserve project-local configuration and verify `.gitignore`/lock/dependency consistency in the same change. Before updated Skill files are used, review the diff between the adopted revision and the selected revision in a PR or an equivalent recorded review; tag and lock checks establish provenance and consistency, not content review. If an update stops after updating the lock but before the review is recorded, preserve the predecessor revision and the pending-review state, and check that state before using the files even when the keep branch matches. A previous instruction's tag/SHA is provenance, not future policy. Explicit version requests, reproduction and candidate freeze may pin to a specific tag/commit only for the stated purpose/duration; keep candidate/predecessor SHA and evidence immutable. On resolution failure report unverified, never call the installed version latest; continue only work safe on the available version. Child tasks reuse the parent's checked resolution rather than repeating network calls.
