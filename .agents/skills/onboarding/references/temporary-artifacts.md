# Project-local temporary artifacts

Resolve the physical project management root before any agent-created scratch write. A linked checkout is not a new management root. Remote/isolated executors need their own explicitly provisioned project root.

| Path under project root | Ownership |
| --- | --- |
| .tmp/worktrees/<ticket-id>/ | authoring checkout |
| .tmp/runs/<attempt-id>/ | temporary scripts, logs, dumps, smoke/eval, raw evidence, captures, browser profiles, execution copies and references/<owner>/<repo>/ |
| .tmp/ inside an admitted worktree | local runtime state, physically under management root |

Use stable identities and create only needed subdirectories. Gitignore .tmp/ at every checkout. No ad hoc root-level smoke/eval/evidence/logs folders, OS temp, home, Desktop or sibling project writes. Tracked source, permanent tests/fixtures/specs, required delivery artifacts and minimal durable proof retain canonical locations. Promote only necessary reproducible artifacts, not bulk trial logs. Existing Git metadata, toolchain installations and host-managed caches have separate ownership; no unapproved external scratch exception.

## Host ownership

Respect explicit host/user/tool placement and permission rules; they are not permission to write outside the admitted project scratch boundary. Do not invent persistent host roots or personal absolute paths. Resolve ownership, allowed location and write authority non-destructively before modifying existing data. Never move, delete or overwrite another user's or session's assets without authority. If a required external persistent location is unknown, use existing host-provisioned routes or stop that operation; do not invent a fallback or widen sandbox rights.

## Admission and enforcement

- Set TEMP/TMP/TMPDIR and backend output/profile/cache paths before starting children. Variables, gitignore and after-the-fact inventory do not enforce writes. Resolve physical paths, reject symlink/junction/reparse-point and absolute/relative traversal; enforce with actual sandbox/ACL/runner permissions. Separate authorized source writes from scratch writes. If the boundary cannot be enforced, reject the route.
- Worktrunk: verify per-project user config or invocation override `{{ repo_path }}/.tmp/worktrees/{{ branch | sanitize }}`, resolve physical root, collisions and path before creation, and set temp environment on invocation. No sibling defaults or arbitrary --path. [Worktrunk config](https://worktrunk.dev/config/). Plain Git: use explicit contained path. Other supported frontends: configure the real creation root or refuse creation. A setup hook after checkout cannot prove prevention. Resolve the main worktree from NUL-delimited Git porcelain metadata, not the parent of git-common-dir. Bare/ambiguous roots require explicit provision; the standard setup rejects them without a verified root.
- Use stable ownership, finite retention and byte budgets. Reclaim only safe owned data after run closure; inspect active leases, tracked/untracked/ignored data and remote preservation before worktree removal. Inventory existing scattered files; safely migrate or reclaim after ownership is established. Never indiscriminately delete user data.

## Adoption proof

Materialize actual settings and guards. Qualify Windows/macOS/Linux/WSL independently, including child writes, symlink/junction, overrides, parallel attempts, interrupted runs, retention and dirty/ignored worktrees. Verify outside writes are denied before mutation, legitimate source changes work, and real paths/residual inventory match. A setup hook that detects an already misplaced worktree is not prevention. Mark unenforceable routes BLOCKED, not PASS. No additional routine GUI or full release gate.
