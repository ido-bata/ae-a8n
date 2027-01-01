# Repository settings and merged-head lifecycle

For a release-driven solo repository, require merge commits only, native `delete_branch_on_merge=true`, PR required and conversation resolution on main, zero mandatory approvals (including CODEOWNERS, last push, designated reviewers and extra approval for unattributed changes when exposed by the API). Preserve unrelated protection, explicit project exceptions and current-interaction release-to-main authorization. Do not create a redundant periodic deletion job.

Set REPO to the verified owner/name. On initialization/re-setup with authority, read actual settings:

```sh
gh api "repos/$REPO" --jq '{delete_branch_on_merge,allow_merge_commit,allow_squash_merge,allow_rebase_merge}'
gh api --paginate "repos/$REPO/rulesets?includes_parents=true"
gh api "repos/$REPO/rulesets/$RULESET_ID"
gh api --paginate "repos/$REPO/rules/branches/$BRANCH"
gh api "repos/$REPO/branches/$BRANCH/protection"
```

URL-encode branch names. Inspect applicable repo-owned and inherited rules on default/release/ticket branches and classic protection. Distinguish absent rules from access-denied/unknown. Repair only mismatching repo-owned fields when authorized: for repo settings use PATCH with `-F delete_branch_on_merge=true -F allow_merge_commit=true -F allow_squash_merge=false -F allow_rebase_merge=false`. For pull_request rules and classic required reviews use approval count 0, code owner and last push false, no designated required reviewers; disable additional mandatory approval fields supported by the version. Preserve every unrelated rule in updates. Never edit inherited policy without authority. Read back after writes; do not claim settings repaired without actual API evidence.

Before merge, record head SHA, base, open downstream PRs, dependency state. After merge re-read actual refs/PRs, verify reachability and expected native retarget; correct surviving base and rerun affected verification. Do not restore a deleted merged head merely for publication. Publish using immutable merge SHA and tag, never a mutable/deleted ref. If deletion is blocked by protection, use existing safe cleanup once all dependencies and commits are preserved, not force or bypass. Report unverified settings and cleanup debt distinctly. Zero GitHub Approve count does not authorize a release merge.
