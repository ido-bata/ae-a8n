# Repository lifecycle reconciliation

このreferenceは [`github-delivery`](../SKILL.md) の post-landing reconciliation が定める sweep 手順。recovery、onboarding、task completion時にremote branch / open+merged PR / Issue stateを突き合わせ、最低限次を修復する。

- meaningful unlanded changesを持つnon-release durable branchにPRがない -> intended Issue/base/stackをrepository evidenceから復元してPRを作成
- Draftだがreadiness gate済み -> Readyへ遷移
- Ready ticket PRにreal blockerがない -> autonomous landing
- target release trunkへland済みだがIssue open -> explicit close
- landed/merged ticket branchが残存 -> dependency確認後delete
- release PRがbulk/autonomous landing候補へ混入 -> 除外

intended baseを安全に復元できない等、本当に解けない場合だけblockerとして残す。
