---
name: github-delivery
description: GitHub または TanStack Source で Issue / PR、依存、review、release を扱う。
keywords:
  - pull request
  - merge
  - release
---

# GitHub Delivery

Layer: **Operating Model + Practice**

[正本選択](references/forge.md) と scripts/route.mts で forge・ref を確認する。Goal・受入条件・依存・単一の書き手・現行 SHA の独立検証とリリース時の明示承認を維持する。native 選択時は [導入・専用手順](references/native.md) へ進み、以降の GitHub 手順は適用しない。Issue / PR の形は Constitution に固定しない。
## Source of Truth

- released source state: `main`
- active sprint/release integration state: `release-x-y-z`
- durable work state: GitHub Issues (Goal, plan, acceptance; no plan files)
- dependency state: GitHub Issue dependency metadata
- release planning / health / portfolio state: GitHub Milestones / release-tracking Issues / committed records
- ticket review/integration: Pull Requests
- transient execution state: Supervisor

`main` はリリース済み・統合済みの安定状態を表す。
通常のticket PRを直接 `main` へ向けない。

## Landing authority boundary

PR landing前にcurrent PRを再取得し、actual head/baseから **ticket-class / release-class** を分類する。

### Ticket-class

- `base != main`
- current ticket/release integration topologyに属する
- 通常はticket branch -> target `release-*`、またはdependent ticket -> immediate predecessor ticket branch

ticket-class PRはper-PR user merge authorizationを要求しない。acceptance criteria、current-SHA validation、blocking review/conversation、staleness等のapplicable readiness/quality gateを満たしreal blockerがなければ、Agent/Coordinatorはready-to-mergeで停止せずlandingまで進める。ただしrelease candidate freeze中は同じrelease trunkへの候補外ticketの自律landingを保留し、実装・reviewは継続できる（ADR-0032）。

standaloneではAgent / subagent / Coordinator / Supervisorがticket landingを実行できる。[parallel-orchestration](https://github.com/rebuildup/aude-skills/blob/main/skills/parallel-orchestration/SKILL.md)下でshared durable integration stateへのordered landingが必要な場合はCoordinator / Supervisorがlandingを実行し、worker/subagentはvalidated candidateをhandoffする。

### Release-class

- `base == main`
- `head == current release-*`

release-class PRだけはexplicit user authorizationを必要とする。Ready/mergeable、green validation、approval、ticket PRへのstanding autonomous landing authority、genericな `readyなPRをmerge` / `cleanup` / `最後まで進めて` 等からrelease authorizationを推定しない。

release PRはbulk/autonomous ticket landingとauto-mergeから常に除外する。userがcurrent interactionで対象release PRまたは明確なrelease actionをexplicitにauthorizeした場合だけmergeできる。authorization後もcurrent head/base/SHAを再取得し、materialにcandidateが変化していればauthorization applicabilityを再確認する。

`base == main` かつheadがcurrent release branchでないPRはinvalid integration pathとしてlandingを拒否する。

quality gateは「candidateがlanding可能な品質か」を判定する。ticket-classではその成功後に自律landingへ進み、release-classでは別途explicit authorization gateを要求する。ticket authorityをrelease authorityへ伝播させない。

## Pull Request merge method

current release-driven profileでは、GitHub PR landingは **merge commit (`merge`) のみ**（ADR-0018）。設定変更が依頼に含まれる場合のみ、repository settingsは `allow_merge_commit=true` / `allow_squash_merge=false` / `allow_rebase_merge=false` / `delete_branch_on_merge=true` へreconcileし、権限不足なら差分をblocker/limitationとして報告する。Agent / automationはmerge APIでmethodを暗黙選択せず `merge` を明示する。

squash merge / rebase mergeは使用しない。branch-local `git rebase` はstack maintenance / conflict解消のbranch mechanicsとして許可する。stack landingがmerge commit semanticsを保証できない場合はordered merge-commit landingへfallbackする。method固定からauthorizationを導出しない。
#### Orchestrated workflow landing boundary

[`parallel-orchestration`](https://github.com/rebuildup/aude-skills/blob/main/skills/parallel-orchestration/SKILL.md) の execution model 下では、Agent / subagent / worker は **target release integration branch (`release-x-y-z`) や `main` への shared durable integration state への ordered landing を直接実行しない**。landing は Coordinator / Supervisor が durable integration の責務として行う。

- ticket-class candidateはreadiness/quality gate通過後、追加authorizationなしでCoordinator / Supervisorへlanding handoffする。
- release-class candidateはexplicit user authorization scopeもhandoff artifactへ含め、Coordinator / Supervisorはcurrent refs/SHAとauthorization applicabilityを再検証してからlandingする。
- standaloneでrelease PRを扱うAgentは、explicit release authorizationがある場合に限り直接landingできる。

この境界を越えてworker/subagentがshared durable integration stateへlandingした場合、resultはstale candidateとして扱いreconciliationする。

## Main protection / release-only integration

GitHub上で保護機能を利用できるrepositoryでは、`main` をbranch protection / rulesetで保護する。

標準baseline:

- `main`変更にはPull Requestを必須とする
- required approving review countは **0** とし、個人開発で自己approvalを要求しない
- conversation resolutionを必須とし、未解決review conversationを残したままmergeしない
- required status checksは **既定で設定しない**。存在しないCI/check名を推測・固定してmergeを停止させない
- CIが存在する場合はquality evidenceとして確認するが、branch protectionの固定required checkとは分離する
- direct push / direct web edit / force push / deletionを通常運用で許可しない
- normal actor/adminが保護を日常的にbypassする運用を作らない
- `main`への正規delivery pathは current `release-x-y-z -> main` release PRだけとする
- ticket branch / arbitrary branchから`main`へ向いたPRはmerge対象にしない

GitHubの標準branch protection/rulesetではPR head branch patternを直接制約できないため、存在しないrequired status checkを捏造して補わない。source branch制約はproject policy / release automation / merge executorで検証し、`base == main` かつ `head == current release-*` でないPRのmergeを拒否する。既にrepository固有の信頼できるguardが存在する場合は利用できるが、そのcheck名を他projectへ固定継承しない。

readiness reportでは `ruleset enforced` と `merge-executor policy enforced` を区別する。外部guardがない場合、GitHub UIで任意headからのPR mergeを完全に禁止できるとは報告しない。Agentがmerge APIを呼ぶ直前には必ずbase/headを再取得してpreflightする。

初期化・再setup時の実設定、必須Approve解除、自動削除、権限内修復とread-backは [repository settings](references/repository-settings.md) に従う。調査のみはread-only。release承認境界を維持する。

## Weekly planning / adaptive release batching

週次はplanning checkpointであり公開日ではない。1 release train = 1 target version = 1 release branchを維持し、週内の早期release・複数週への持ち越しを許容する（ADR-0032）。

versionは変更の意味・互換性・user指定に従う。major/minor/patchは公開意図から選び、週次境界だけでbumpしない。

canonical format:

`release-<major>-<minor>-<patch>`

release train開始時に`main`からbranchを切る。緊急patchもrelease PRを経由。候補はscope・価値・滞留・リスク・release-only実測コストで判定しPR数だけで決めない。手順は [adaptive-release-batching.md](./references/adaptive-release-batching.md)・[scope-authority-reconciliation.md](./references/scope-authority-reconciliation.md) に従う。

active な `release-*` が無い場合、次の durable ticket が integration base を必要とした時点で delivery agent / Coordinator は `main` から `release-x-y-z` を自律作成してよい。version は蓄積 scope の semver 意図で選ぶ。train 開始は operational act であり release merge authorization とは別物。version 意図が分かれる場合のみ escalate する。

### Delivery forecast / capacity

1週間はplanning cadenceであり、完了時期のestimateではない。release/milestoneの完了時期・capacity・carry-over・agent数変更効果の判断には [`agent-delivery-estimation`](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-delivery-estimation/SKILL.md) Skillを使う。

- Issue Sizeをcalendar durationにせず、AIの主観estimateも根拠にしない
- Work Unit、dependency、実測throughput、human/CI/external wait、usage limitを使う
- active releaseの観測snapshot/deltaには `scripts/delivery-status/`（`--snapshot-out`/`--prev-snapshot`）を使う
- material unknown時は `complete/conditional/unavailable` を維持し日付を捏造しない
- sprint実績を次回calibrationへ戻す

Opt-in時のIssue/PR投影は [`parallel-orchestration`](https://github.com/rebuildup/aude-skills/blob/main/skills/parallel-orchestration/SKILL.md) の activity sharing に従う。candidate checkout（repository root 基準）では `skills/parallel-orchestration/references/activity-sharing.md`、subset installation では [activity sharing](https://github.com/rebuildup/aude-skills/blob/main/skills/parallel-orchestration/references/activity-sharing.md) を使う。

## Issue

durable planning unitは原則GitHub Issueにする。

Issueのtitle/bodyは日本語を標準とする。

最低限、該当するものを明示する:

- 目的 / user-visible outcome
- acceptance criteria
- scope / non-scope
- dependency / blocked-by
- priority
- size
- area/component
- target version
- release date
- accountable assignee

短命なresearch/worker subtaskまでIssue化する必要はない。

Issue dependency graphはcanonical dependency SoTであり、Git branch topologyだけでdependencyを表現しない。

## single-forge planning

release planning / health / portfolioも選択したforgeを唯一の正本とする。GitHub Milestonesにscopeとtarget date、release-tracking Issueまたはcommitted release recordにgoal・health・blocker・decisionを記録し、PRとimmutable evidenceへlinkする。外部control planeやmirrorを要求しない。詳細は[single-forge source of truth](https://github.com/rebuildup/aude-skills/blob/main/docs/specs/github-only-source-of-truth.md)に従う。

## Sprint / release cycle

1. 週次planning windowを置き、release intent / scopeとtarget versionを決める。release dateは [`agent-delivery-estimation`](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-delivery-estimation/SKILL.md) のevidence-backed forecastまたは外部deadlineと区別する。週次終了自体はpublication triggerにしない。
2. 新しいrelease trainの開始時に `release-x-y-z` branchを `main` から作成する。
3. sprint goalを定義する。
4. Ready ticketを選択する。
5. dependency / stack候補 / capacityを確認する。中長期capacity判断では [`agent-delivery-estimation`](https://github.com/rebuildup/aude-skills/blob/main/skills/agent-delivery-estimation/SKILL.md) のcurrent evidence / bottleneck / forecast statusを参照する。
6. ticketごとにnumber-only branchを作る。
7. 最初のmeaningful commitをremoteへpublishし、remote head SHA一致を確認した直後にPRを必ず作成し、metadataとstateを設定する。active/incompleteならDraft、readiness条件を満たしていればReady for reviewとする。
8. isolated workerをdependency/WIP制約内で並行起動する。
9. independent ticketまたはstacked ticketをreviewし、current landing candidateを検証する。
10. ticket/stackをReady + landing可能状態へ持っていく。
11. ticket-class PRをdependency順にmerge commitで自律landingし、target release trunkへの到達を確認する。
12. target release trunkへlandしたticketのlinked Issueを明示的にcloseし、dependent PRをreconcileしたうえでsafeならlanded ticket branchを削除する。
13. repository stateをsweepし、PRなしticket branch / Ready未landing ticket PR / land済みopen Issue / merged後残存ticket branchを修復する。
14. 週次またはproject-local triggerでrelease review（hold/candidate/blocked）。candidateならscope/SHAをfreeze、候補外landingを保留し、current SHAでrelease gateを実行する。候補変更時は再検証し、GitHubのrelease decision recordをreconcileする。
15. explicit release-merge authorizationがなければrelease merge前で停止する。authorizationがある場合だけrelease PRを `merge` methodで `main` へmergeし、merge commit / resulting `main` SHAを確認する。
16. project-local release contractに従い、version tag / GitHub Release / package / deploy / store artifact等のpublication処理を実行する。release PR mergeだけでrelease completeとしない。
17. publication artifactをprovider/APIから再取得し、expected version・expected release SHA・draft/prerelease state・artifact availabilityを検証する。publicationが欠落・stale・別SHAならrelease blockerとして閉じるまで継続する。
18. immutable merge SHAでpublicationを検証し、merged headの自動削除を確認。残存時のみsafe cleanup。
19. 候補外の未完了ticket/stackは次releaseへ明示的にretarget/rebaseし、dependencyとvalidationをreconcileする。release後はpublication済み `main` を基準に次のrelease trainを開始する。

## Release publication invariant

`release-x-y-z -> main` のrelease PR mergeはintegration完了であり、publication完了そのものではない。

projectごとに「何が存在すればreleasedか」をproject-local release contractとして定義する。対象例:

- semantic version tag
- GitHub Release
- package registry artifact
- deploy / environment promotion
- desktop/mobile installer・store artifact
- checksum / provenance / attestation

最低限のinvariant:

- expected versionとrelease merge commit / release source SHAの対応を固定する
- publication automationは再実行しても安全なidempotent operationにする
- existing tag/artifactがexpected SHAと異なる場合は上書きせずfail closedする
- merge成功を根拠にpublication成功を推定しない
- publish command / workflow successだけで完了せず、provider/APIからartifactを再取得して実在とidentityを確認する
- GitHub Releaseを採用するrepositoryではdraft / prerelease状態もrelease contractに含める
- publicationが人手・権限・store review等に依存する場合は、integration complete / publication pendingを別状態として報告する

post-merge verificationでpublication artifactが存在しない、expected release SHAを指さない、またはrequired artifactが利用不能ならreleaseは未完了として扱う。

## Ticket branch

原則、1 top-level Issueにつき1 durable ticket branchを作る。

canonical format:

`<issue-number>`

例:

- `123`
- `418`
- `1024`

branch名に `issue/` prefix、slug、title、type等を追加しない。

nested workerが返すephemeral immutable ref/commitはこの命名規則の対象外でよい。

## Branch creation and PR creation are one start procedure

**active durable ticket branchにはpublished remote headとPRを必ず持たせ、PR stateを実際の作業状態と一致させる。**

GitHubはremoteで解決できないheadやbaseと差分のないbranchにはPRを作れないため、canonical sequenceは次の通り:

1. durable branchを作成する
2. 最初のmeaningful commitを直ちに作る
3. そのcommitをcanonical remoteへpublishする
4. remote branch head SHAがpublishしたcommit SHAと一致することを確認する
5. PRを直ちに作る。active/incompleteならDraft、readiness条件を満たしていればReady for reviewとする
6. published commit + PRがない状態でactive implementationを継続しない

「後でpushする」「後でPRを作る」は禁止する。

このruleはhuman / Coordinator / implementation worker / subagentのすべてに適用する。
subagentがdurable branchを作る権限を持つ場合、そのsubagent自身がpublish + remote head検証 + PR作成/state設定まで完了する。remote publicationまたはPR mutation権限がないworkerはfirst meaningful commit後ただちにSupervisor/Coordinatorへcontrolを返し、Supervisor/Coordinatorがcommit publication・remote head SHA確認・PR作成/state設定を完了するまで追加implementationを進めない。

Ephemeral immutable worker ref/resultはdurable branchではないため対象外。

## PR metadata is required state

PRはdiffだけではなくdurable work stateである。ただし、durable stateとPR proseを同一視しない。

作成時にrepository evidenceからnative GitHub metadataを評価し、最低限次を設定する。

- linked Issue。number-only ticket branch `<issue-number>` ではPR本文に `Closes #<issue-number>`（cross-repositoryならqualified reference）または同等のnative linked-Issue relationを必須とし、PRから対応Issueを一意に再発見できるようにする。ただしnon-default release trunkへのlandingでは自動closeに依存せず、landing確認後にIssueを明示closeする
- accountable assignee
- reviewer request / CODEOWNERS-derived reviewer
- repositoryで定義済みの適切なlabels
- target release branch
- stacked PRならstack trunk / immediate predecessor / relevant successor context

PR bodyはreviewerがchangeを理解・評価するためのartifactとして書く。必要に応じて次を含める。

- purpose / intended outcome
- implementation summary
- acceptance criteriaまたはその参照
- non-obvious design decision / constraint
- review判断に必要なvalidation evidence
- merge後も意味を持つlimitation / migration / compatibility note

current head SHA、ahead/behind、bot status、branch同期履歴、tool invocation、trial-and-error等を、作業contextに存在するという理由だけでPR bodyへ転写しない。GitHub checks、branch state、review status等のmutable stateはnative surfaceをcanonicalにし、proseへ重複させるのはreader判断に必要な場合だけにする。

ownership、scope、stack position、review requirementが変わった場合はmetadataも更新する。

存在しないlabelを勝手に作る、関係のないreviewerを形式的に指定する、PR author自身を自己reviewerとして埋める、という運用はしない。meaningful reviewer不在をPR bodyへ自動記録せず、それがreview/merge semanticsの理解に必要な場合だけ説明する。

PR title/body/review discussionには [`writing-discipline`](https://github.com/rebuildup/writing-skills/blob/15b4c08/skills/writing-discipline/SKILL.md) を適用し、Select -> Compose -> Rereadを経てreader-oriented proseへ整える。

Issue/PR title/body/review discussionは日本語を標準とする。自動レビューの役割分離・default branch 正本 `REVIEW.md`・Nit/ラウンド上限・再発バグ昇格は [review policy](references/review-policy.md) に従う。

## Independent ticket PR

hard predecessorを持たないticketはtarget release branchをdirect baseにする。

```text
main
└─ release-x-y-z
   └─ 123
```

PR:

`123 -> release-x-y-z`

## Dependency-aware stacked PR

同一repository・同一target release内でlinear hard dependencyを持つtop-level Issuesはstacked PRを使用してよい。

```text
main
└─ release-x-y-z
   └─ 123
      └─ 124
         └─ 125
```

PR:

- `123 -> release-x-y-z`
- `124 -> 123`
- `125 -> 124`

全ticketはtarget release `release-x-y-z` を共通stack trunkとして持つ。

Stack eligibility:

- same repository
- same target release
- real hard dependency
- stacked segmentがordered chainとして表現可能
- predecessorにreviewable immutable commit/snapshotが存在

Issue dependency graphがbranchする場合、無理に1本のlinear stackへ変換しない。
PR stackはIssue dependency graphのlinear pathをexecution/integration topologyへprojectionしたものにすぎない。

`1 top-level Issue = 1 durable ticket branch = 1 ticket PR` はstackでも維持する。
1 Issueを細切れのdurable PRへ分割するためだけにstackを使わない。

## Stack-ready execution

predecessorがrelease branchへ未mergeでも、reviewable immutable snapshotが存在すればdependent ticketを開始してよい。

開始時に少なくとも以下をpinする:

- predecessor Issue/PR identity
- predecessor commit SHA / immutable snapshot
- common target release
- immediate PR base

predecessor reviewで変更が入った場合、downstreamをdependency orderでrebase/updateし、影響したrequired validationを再実行する。

古いgreen resultを異なるSHAへ流用しない。

## Ready for review

Draftは未完了作業の一時状態である。次の条件をすべて満たしたopen PRは、userの明示指示を待たず速やかにReady for reviewへ移す。PR作成時点ですでに条件を満たす場合は最初からReadyとして作成し、形式的なDraft -> Ready往復を行わない:


- Issue acceptance criteriaを実装済み
- current SHAに対するstage-specific ticket-level integration quality gateを実行済み
- blocking known issueが解消済み、または明示的にscope外
- PR description / assignee / labels / reviewer metadataが現在の実装と一致
- required reviewerをrequest済み。meaningful reviewer不在はreview/merge semanticsへ影響する場合だけreaderに必要な形で説明し、mutable stateとして恒常的にserializeしない
- target release branchまたはimmediate stack predecessorとのstaleness/conflictを処理済み
- predecessor変更によるdownstream revalidationを処理済み

## Ticket landing / Done

IssueのDone条件:

- acceptance criteria satisfied
- current landing candidateに対するapplicable project validationを実行済みで、既知の失敗を残していない
- blocking review / conversation resolved
- release/stack staleness handled
- ticket changesがtarget release trunkへland済み
- linked Issue explicitly closed after successful trunk landing

independent ticketでは通常のticket PR mergeがそのままtarget release trunkへのlandingになる。readiness/quality gateを満たしreal blockerがなければ、追加のuser merge authorizationを待たずmerge commitでlandingする。

native stackもticket-class。preview固有の挙動に依存せず、bottomからdependency順に、全対象ticketのacceptance / review / current-SHA validationを確認する。中間branchへのmergeはDoneではない。

native stack landingを使えずordinary nested PRへfallbackする場合、例えば `124 -> 123` の通常mergeはintermediate integrationにすぎない。#124のchangesがtarget `release-x-y-z` へ到達するまでIssue #124をclose/Doneにしない。

contiguous stack groupまたはstack全体を一括landingする場合、含まれるすべてのticketが個別にacceptance criteria / review / current-SHA validationを満たしていることを確認する。landing後に各GitHub Issueを明示的にreconcileする。release-level stateもGitHub上で必要に応じてreconcileする。

`main`へのmergeをIssue単位のDone条件にはしない。Issue Done boundaryはtarget release trunkである。

GitHubのclosing keywordはdefault branch向けPRでのみ自動closeに使えるため、release trunkへのlanding成功確認後にCoordinatorまたはdelivery automationがIssueを明示的にcloseする。

各stacked merge前に [repository settings](references/repository-settings.md) に従い下流PRのhead SHA・base・依存状態を記録する。

### Post-landing reconciliation / branch cleanup

target release trunk landing後は次を同じticket operationとして実行する。

1. ticket changesがtarget release branchからreachableであることを確認する
2. linked GitHub Issueをcompletedとして明示closeする
3. merge前の下流PR記録と現状を比較し、native retarget後も漏れなく照合する
4. dependencyがあればsurviving baseへretarget/rebaseし、affected validationを再実行する
5. native retarget/deletionを再取得して照合し、残存branchのみ安全に削除する

Issue closeやbranch cleanupを「後で行う任意housekeeping」にしない。削除権限/APIが利用できない場合はcleanup debtをdurableに残してblocker/limitationとして報告するが、黙ってstale branchを正常状態にしない。

### Repository lifecycle reconciliation

recovery、onboarding、task completion時のremote branch / PR / Issue sweep手順は [lifecycle-reconciliation.md](./references/lifecycle-reconciliation.md) に従う。

## Release integration

release branchはticketを集約する開発中のintegration lineであり、常時release-readyではない（ADR-0036）。

release branchはrelease train開始時に作成する。GitHubは`main`と差分がない状態ではPRを作れないため、release branchに最初のmeaningful integrated differenceが入った直後にDraft release PRを作成する。zero-diff release branchだけはDraft PR invariantの例外である。

Draft release PRにもassignee / reviewer / labels / release goal / included Issuesを維持し、readiness達成後はReadyへ遷移する。mutable validation stateはGitHub checks等を正本にし、PR本文には判断に必要な意味だけ書く。

release候補のscope/SHAをfreeze後、release branchでfull gateと一時証跡棚卸し・メディア確認（[lifecycle](https://github.com/rebuildup/aude-skills/blob/main/skills/quality-gate/references/evidence-and-media-lifecycle.md)）を実行する。freeze中の新規landingは禁止し、SHA変化時は再実行する（[candidate review](./references/adaptive-release-batching.md)）。

release PR:

`release-x-y-z -> main`

最低限:

- release goal
- included Issues/PRs
- breaking changes
- migration notes
- release判断に必要なverification scope / evidence。CIのあるrepositoryではnative checksを正本とし、本文にはreaderが再確認に必要な時だけpointerを置く。CIのないrepositoryでは、検証したSHAと、controlを再実行するcommandを書く
- durable known limitations
- version/release metadata

public repositoryでは`main` protectionにより、このrelease PR以外の経路で`main`を更新できない状態を維持する。

release gate成功はrelease PRをready-to-mergeにするquality evidenceであり、release merge authorizationではない。release PRはbulk/autonomous ticket landingとauto-mergeから除外する。genericなmerge/cleanup/finish指示ではreleaseをmergeしない。current interactionで対象release PR/actionへのexplicit authorizationがなければReadyまで整えて停止し、current head SHA / release gate / blockersを報告する。authorizationがある場合だけ、直前にactual head/base/current SHAを再取得して `base == main` かつ `head == intended current release-*` を確認し、`merge` methodでmergeする。

release PRがmergeされた時点で `main` がそのversionのreleased source stateになる。

release PR merge後もtag / deploy / package / store等のproject-defined actual availabilityを確認し、GitHub上に `Released` checkpointと配布証跡を記録してからrelease-tracking Issue / Milestoneをcloseする。

## Version / tag-triggered release consistency

versionはSemantic Versioning `MAJOR.MINOR.PATCH` をcanonical formとする。external ecosystem上の明確な理由がない限り省略形式を使わない。

tag pushをpublish/release triggerとして使用するprojectでは、tag versionとauthoritative package/project versionを必ず一致させる。

例:

- tag: `v1.4.2`
- authoritative version: `1.4.2`

release automationは不一致を自動修正して続行せずfailする。

conditional minimum sequence:

1. tag format validation
2. semantic version extraction
3. authoritative version comparison
4. current release SHAに対するfull applicable release gate
5. release build/package
6. successful validation後のみpublish/release

複数release unitを持つprojectではauthoritative version sourceまたはunitごとのversion policyを明示する。

adaptive release branch modelとtag releaseは競合しない。release branch/PRがsource delivery、tag/publishがartifact deliveryに使われる場合、両者が同じintended version/SHAを指すことを検証する。

## Multi-agent integration

- 1 top-level Issue = 1 ticket branch = 1 ticket PRを基本とする。
- independent ticket PR base = target `release-x-y-z`。
- stacked dependent ticket PR base = immediate predecessor ticket branch。
- all stack members share one target release trunk。
- implementation workerはticket branchを複数agentで直接共有しない。
- nested workerはresolved immutable identityへpinされたcommit/ref resultを返す。
- durable branchを作るworker/subagentにはremote publication + PR creation/state / metadata contractも適用する。
- Coordinator/Supervisorだけがorchestrated shared durable integration stateへ順序立てて統合する。
- ticket-class landingはreadiness/quality gate通過後に追加authorizationなしで進める。
- release-class landingだけexplicit user authorizationを要求する。
- merge/landing前にtarget release / predecessor / current validation SHA / actual head+base classificationを確認する。
- Doneへ移す前にactual target release trunk上のlandingを確認し、Issue close + safe branch cleanupまでreconcileする。
- `main` protection/rulesetを上記baselineで初期化・検証し、merge executorはrelease-only main source invariantを確認する。

## Language policy

- Issue title/body: 日本語
- PR title/body/review discussion: 日本語
- internal planning docs: 日本語
- commit message: 英語
- source code: 英語

commit format:

`<work-prefix>: <extremely concise title>`


## Refinement boundary

GitHub delivery topologyを変更する場合、最低限次を維持する。

- durable work identityとdependencyを別actorから再発見できる
- integration candidateとvalidation/review evidenceを対応付けられる
- current/released source stateのcanonical authorityが曖昧にならない
- consequential landingのauthority boundaryが維持される
- interrupted workをconversation historyなしでreconcileできる
- valid workがdelivery ceremonyだけで不必要に停止しない

branch名、PR creation/state timing、release branch cadence等はcurrent profileのdefaultであり、上位guaranteeを満たすalternativeを一律に禁止しない。
