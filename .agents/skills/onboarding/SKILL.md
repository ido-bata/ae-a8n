---
name: onboarding
description: 新規参入者が会話履歴や個人環境に依存せずprojectを理解・起動・検証・開発開始・作業復旧できるdocumentationを初期化・更新する時に使用する。
keywords:
  - new teammate
  - newcomer
  - bootstrap
  - startup
  - repo
  - repository
  - runbook
  - project setup
  - getting started
  - developer onboarding
  - codebase overview
  - how to run
  - project documentation
  - new developer
  - setup guide
---

# Onboarding

[正本選択](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/references/forge.md) を先に確認する。


onboarding documentationは「READMEがある」ことではなく、fresh contributor / fresh agentがproject truthへ自力で到達できることを目的とする。

## 1. Onboarding completion target

新規参入者が会話履歴・個人memory・既存memberの口頭説明なしで最低限次を行える状態にする。

1. projectの目的とscopeを理解
2. architecture / major boundariesを把握
3. local environmentをbootstrap
4. application / serviceを起動
5. test / validationを実行
6. weekly sprint / target release / Issue dependencyを確認
7. Issueを選びticket branchを作成
8. first meaningful commitをremoteへpublishし、remote head SHA一致を確認した直後にPRを作成し、作業状態に応じてDraft/Readyを設定したうえでassignee / reviewer / labels / Issue linkage / target release / stack contextを設定
9. independent ticketかstacked dependent ticketかを判断
10. decision / design / ADR / Skillの参照先を発見
11. common failureを切り分け
12. 中断されたticketをIssue / PR / Git / checkpointから復旧

## 2. Mandatory artifact placement

必要性が成立したものだけを正規位置へ置く。作成リストではない。rootはrepository、package-rootは実在する独立packageのroot。別位置への複製は禁止。

| 内容 | 正規位置 |
| --- | --- |
| Goal・要求差分・計画・依存・受入条件 | GitHub Issue本文・native dependency。進行はIssue/PR。日付付きplan/task/sprint/migration memoをcommitしない |
| review・候補SHAの検証結果・承認 | 対応するPR/Issue/CI。生データは `.tmp/runs/<attempt-id>/` |
| 入口・貢献・ライセンス・agent dispatcher | rootの `README.md`、`CONTRIBUTING.md`、`LICENSE`、`AGENTS.md` |
| 現行設計・永続仕様 | `docs/architecture.md`、独立契約のみ `docs/specs/<domain>.md`。Issueの計画・状態を複製しない |
| 長期設計判断と理由 | `docs/adr/ADR-<number>[-<slug>].md`（番号は必須、slugは小文字ASCII英数字のkebab-caseで任意。同一番号のADR正本は一つで、slugは別決定を区別する識別子ではない）。通常の実装判断はIssue/PR |
| 開発・障害対処・security・recovery | `docs/development.md`、`docs/troubleshooting.md`、`docs/security.md`、`docs/recovery.md`。独立したreader taskがなければ入口文書へ統合 |
| release手順・継続利用するupgrade文書 | `docs/release.md`、版固有の独立契約のみ `docs/releases/v<version>.md`。公開履歴はGitHub Release、計画はGitHub Issue |
| 公開・配布用asset（画像・動画等） | 所有application/packageの `public/<asset>`。独立した意味のあるasset群のみdomainを切る。内部build入力はnative SDK必須位置 |
| 製品source・型・schema | package-rootの `src/<domain>`（native既定位置がある場合はそれ）。型・schemaは所有domainに隣接 |
| test・fixture | 対象隣の `<subject>.test.<ext>` / native test module。外部consumerとして実行するtestのみ `tests/<behavior>.<ext>`。必要な恒久fixtureはtest隣の `<subject>.fixtures/`、生成fixtureは `.tmp/runs/<attempt-id>/` |
| 過渡patch・migration | 一回の適用用は `.tmp/runs/<attempt-id>/`。継続適用が不可避な依存patchはpackage manager必須位置、永続data migrationはschema所有packageのnative path。適用完了・残存義務なしを確認後に撤去 |
| Agent Skills | 導入済みは `.agents/skills/<name>/SKILL.md`、root `skills-lock.json`。harness adapterはnative path。配布用は `skills/<name>/SKILL.md` |
| 運用設定・実行入口 | native manifest/lock/config、`.github/workflows/<responsibility>.yml`、mise採用時root `mise.toml`。native ownerがなければ `.config/<capability>.json`。codeは所有機能の隣、独立repo checkのみ `checks/<subject>/` |

unit/integration/e2e/external/smokeは検証条件であり所有責務ではない。これらや generic scripts/utils/fixtures/patches/migration/evidence/plans を分類箱として新設しない。test種別はrunner設定・実行入口で選ぶ。単子階層は原則畳む。

初期化/再導入で既存tree・import・CI・配布を同じ変更で整合する。native必須位置や外部契約以外の例外はADRにexact path、根拠、適用範囲、解除条件を明示しownerの承認を得る。未承認の逸脱不可。導出可能な配置一覧を新設しない。`AGENTS.md` には本契約へのpointerと承認済み差分のみを置く。既存検査/CIで機械判定可能な違反と参照切断を拒否し、責務・必要性は差分reviewで確認する。検査をmaterializeせず採用完了にしない。

documentationは作業contextの保存先ではなくreader-facing artifactとして扱う。新規作成・更新時は [`writing-discipline`](https://github.com/rebuildup/writing-skills/blob/15b4c08/skills/writing-discipline/SKILL.md) に従い、Select -> Compose -> Rereadで独立した文章へ整える。

## 3. README minimum

READMEにはprojectに応じて最低限:

- 何を作るprojectか
- support/target platform
- architecture overviewへのlink
- prerequisites
- canonical bootstrap command
- canonical run command
- canonical validation entry point
- reader taskに必要な正本へのlink（全fileの手書きindexは禁止）
- contribution entry point
- recovery entry point / [`agent-recovery`](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-recovery/SKILL.md) Skillへの導線

を置く。

READMEへ内部実装detailを過剰に置かない。

### Public README badges

public repositoryでは、README冒頭のbadgeが読者の判断を速くする場合は積極的に採用する。

badgeは装飾ではなく、projectの現在状態・配布情報・信頼性・主要actionへの短い導線として扱う。候補:

- CI / build / test status
- release / package version
- license
- package downloadsやGitHub Stars等のadoption signal
- deploy / demo / documentation等のaction badge

選定原則:

- projectに実在し、現在も維持されている情報だけを表示する
- GitHub Actionsやhosting/package provider等が公式badge/buttonを提供する場合はそれを優先する
- 汎用badgeが必要な場合はShields.io等のmaintained serviceを使用してよい
- badgeのlink先はstatus details、release/package page、license、deploy target等、表示内容に対応するcanonical destinationへ向ける
- 同じ情報をREADME本文やGitHub UIと重複表示するだけで判断価値が低いbadgeは省く
- private repositoryや、外部読者向けのsignal/actionが不要なrepositoryでは無理に追加しない
- badge数を増やすことを目的にせず、README title直下の可読性と情報hierarchyを維持する


## 4. Development guide

最低限:

- supported host: macOS / WSL/Linux等
- project-local toolchain bootstrap: mise採用時は `mise.toml` / version authority / lock strategyを記述し、lockfile運用なら `mise install --locked` をcanonical bootstrapにする
- runtime/sandbox bootstrap
- dependency install
- env setup
- DB migration/seed
- app/service startup
- local preview / port access
- worker/integration/release validation commands
- generated code handling
- common cache/reset operations

を実repoのcommandから記述する。

存在しないcommandや古いsetupを推測で書かない。

mise採用projectはshell activationへ依存せず `mise exec -- ...` / `mise run <task>` を使える形にし、native canonical version sourceとの二重pinを避ける。external/untrusted PRではmise command実行前にtrust reviewまたはbounded sandboxを必須とし、mise自体をisolation boundaryにしない。

## 5. Architecture guide

visual/structuralに把握できるよう、必要ならMermaid等で次を示す。

- major components/services
- dependency direction
- data flow
- external systems
- persistence boundaries
- trust/security boundaries
- build/deploy/runtime boundaries
- Supervisor / sandbox / checkpoint boundary when agent infrastructure is non-trivial

詳細なdecision historyはADRへ分離する。

## 6. Development decision discovery

新規参入者が次の優先順位を発見できるようにする。

`project-wide policy > design/spec/task instruction > existing implementation majority`

root agent instruction / CONTRIBUTING / development docsから、canonical policy・design・ADR・Skillsへの導線を明示する。

## 7. GitHub workflow guide

現行profileと [github-delivery](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/SKILL.md) に従う。Issue/PR、dependency、branch、Ready/landing、release承認・公開・cleanupの実入口へ案内し、詳細規約は複製しない。project固有のreviewer不在・代替review経路、承認済み差分のみ文書化する。

## 8. Recovery discovery

fresh agentが以前のchatを読めなくても、次を発見できるようにする。

- current Issue / PR / target release
- immediate stack predecessor / pinned predecessor SHA when applicable
- ticket branch / checkpointの見つけ方
- [`agent-recovery`](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-recovery/SKILL.md) Skill
- current/next validation command
- active child/subagentの確認方法
- external side-effect journalの場所
- recovery時にuserへ確認すべき条件

PR欠落・state driftはdurable Issue/branch/baseから修復。Ready ticketはlanding・Issue close・safe cleanupまで行う。release PRはzero-diff例外以外で保持し、explicit authorizationなしにmergeしない。詳細は[`github-delivery`](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/SKILL.md)・[`agent-recovery`](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-recovery/SKILL.md)。

native session resumeの手順だけを書いてrecovery guideとしない。sessionが失われても復旧できるdurable pathを記載する。

## 9. Documentation verification

docsもquality gateの対象にする。

可能なら:

- documented commandsをCI/fresh sandboxで実行
- broken links検出
- setup pathをfresh environmentで確認
- GitHub workflow exampleがcurrent delivery policyと一致するか検証
- public repositoryの`main` protection/rulesetが実際に有効か確認
- [repository settings](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/references/repository-settings.md) に従って実値を照合し、設定変更を依頼された場合に限り権限内で修復・read-backする。調査のみならread-onlyで差分を報告する。未確認/未修復は明示
- recovery pathをfresh agent/sandboxでdrill
- version-sensitive instructionsをupgrade時にreview
- conversation / task / execution contextなしで文章単体を理解できるかreader視点でreread
- chronology dump、不要なcurrent-state記述、context-dependent referent、重複を編集

「READMEには書いてあるがfresh cloneでは動かない」「recovery guideはあるがcheckpointから復旧できない」「CONTRIBUTINGだけ古いPR lifecycleのまま」を許容しない。

## 10. Update triggers

次の場合はonboarding docsを更新する。

- bootstrap/run/validation command変更
- architecture boundary変更
- framework/runtime migration
- mise / toolchain bootstrap / version authority / lock strategy変更
- environment/host support変更
- sprint cadence / release workflow変更
- stacked PR / dependency workflow変更
- branch / PR state / PR metadata lifecycle変更
- public repositoryのmain protection/ruleset変更
- PR merge method / repository merge settings変更
- Supervisor/sandbox/recovery model変更
- recurring troubleshooting knowledgeが増えた
- security/dependency maintenance workflow変更

実装変更でdocsがstaleになるなら同じticket/PR内で更新する。

## 11. Temporary artifact contract

一時的な開発・検証・調査artifactとagent worktreeはproject rootの `.tmp/` 以下に限定する。[temporary artifacts](references/temporary-artifacts.md) を正本とし、初期化・再導入で実設定と `.tmp/` ignoreをmaterializeする。書込境界を強制できない経路は起動しない。正式artifactだけcanonical locationへ昇格する。既存の専用tool/CLI/taskで完結する単発作業では使い捨てscriptを作成しない。hostが配備する共通pre-tool guardを利用し、project側で複製・迂回しない。

## 12. External reference repository contract

調査用cloneは `.tmp/runs/<attempt-id>/references/<owner>/<repo>/` に限定する。rootの `.reference/` や `external/` を新設しない。削除後もfresh clone/build/test/runが成立すること。暗黙の依存・無断copyは禁止し、採用時はlicense・再配布・帰属を確認して正本の所有位置へ反映する。

## 13. Environment / `.gitignore` hygiene

actual dotenvのcanonical policy:

- `.env`
- `.env.development`
- `.env.production`

を実値用として扱いGit ignoreする。

committed schema/example:

- `.env.example`
- `.env.development.example`
- `.env.production.example`

を許可する。

example filesはenvironment variable schemaとして維持し、GitHub Actions / GitHub Secretsで使用するvariable名も対応するexampleへ反映する。secretにはvalueを書かず `SECRET_NAME=` のようにnameだけを残す。public configurationだけsafe example valueを置ける。

GitHubのstored secret valueを後から読み戻せることをbootstrap/recovery前提にしない。localとCIで同じ概念のvariable名を不必要に変えない。

`.gitignore` はstackを調査して最低限次を検討する。

- `.tmp/`
- actual dotenv files
- dependencies
- build outputs
- generated caches
- test / coverage outputs
- tool caches
- OS/editor temporary files
- local secret artifacts

一方、次を誤ってignoreしない。

- source
- lockfile
- reproducibility configuration
- Agent Skills / project agent config
- CI/CD configuration
- committed env examples

重複・相互矛盾するignore ruleを無秩序に追加しない。

このpolicyのためだけにpre-commit hookを新設しない。必要なvalidationはproject scriptとCIから再現可能にする。

## 14. Fresh-clone audit

初期化完了前に、既存machine stateを一度忘れたfresh cloneの視点で確認する。

最低限:

- agent behaviorを定義するcanonical fileは何か
- Skills / adapters / plugin configはどこか
- required binariesとprovision方法は何か
- undocumented global software/configを暗黙要求していないか
- environment variablesとexample schemaは何か
- secrets/trust/authenticationはどう供給されるか
- supported host/runtimeでbootstrapできるか
- home directory config / implicit persistent memoryに依存していないか
- `.tmp/` / actual envがignoredか
- env examples / lock/reproducibility configがcommittedか
- mise等のrepository-controlled bootstrap pathとcanonical `mise exec` / `mise run` entry pointをfresh environmentで再現できるか
- mise lockfile運用ならbounded request + `mise install --locked` で不足entryを検出できるか
- external/untrusted PRでmise実行前のtrust review / bounded sandbox gateがあるか
- native canonical version sourceとmiseに競合する二重pinがないか
- `.tmp/` 内の調査cloneがなくてもbuild/test/runできるか
- local validationとCIが同じcanonical semanticsを呼ぶか
- documented bootstrap/run/validation commandをfresh environmentで実行できるか

hidden dependencyが見つかった場合はdocumentationだけで正当化せず、可能ならrepository-controlled reproducibilityへ移す。

## 15. Initialization completion report

初期化終了時は、単に「完了」と報告せず最低限次を簡潔にexternalizeする。

- detected stack / architecture / target platform
- official guidance investigated
- existing agent configuration
- files created/changed
- Skillsとactivation conditions
- plugins/tools considered
- selected toolsとselection reason
- rejected meaningful candidatesとrejection reason
- ADRs created/updated
- canonical bootstrap/run/validation entry points
- test / quality / CI configuration
- environment / secret schema configuration
- remaining trust/authentication/user gates
- existing quality/dependency debt
- known limitations / unreproducible items

report内容がconversationにしか残らないlong-lived decisionを含む場合は、先にrepository-controlled docs/ADRへ永続化する。
