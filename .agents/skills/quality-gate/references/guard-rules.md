# Guard Enforcement Rule ID Contract (`aude-skills` ↔ `guard`)

- Layer: Practice / Enforcement Contract. Decision: [ADR-0038](https://github.com/rebuildup/aude-skills/blob/main/docs/adr/ADR-0038.md)
- Authority split: `rebuildup/aude-skills` is the single source of truth for rule semantics, violation conditions, and waiver eligibility. `rebuildup/guard` is the mechanical, fail-closed enforcement engine.
- Existing [`code-naming`](https://github.com/rebuildup/aude-skills/blob/main/skills/code-naming/SKILL.md) / structure / placement / hygiene rules remain in [`rules/`](https://github.com/rebuildup/aude-skills/blob/main/rules/README.md) (`naming/*`, `structure/*`, `placement/*`, `hygiene/*`, `code/*`). This document defines the cross-skill `AG-*` rule IDs extending `guard` to all statically enforceable `aude-skills` invariants.

## Structured output & exit contract

- On any violation of a `required` rule (or unreadable/invalid rule or waiver config), `guard` MUST exit with a **non-zero exit code** (fail-closed).
- Each violation MUST be emitted in a minimal machine-readable structure compatible with `guard`'s CLI report format:
  - `rule_id`: Stable Rule ID (e.g., `AG-CI-001`)
  - `severity`: `error` | `warning`
  - `file`: Repo-relative POSIX path
  - `line`: 1-based line number (or `null` when file/repo-scoped)
  - `message`: Concise, deterministic failure reason (MUST NOT suggest waivers or bypasses)
  - `action`: Concrete, imperative remediation step for `error` findings, or self-contained verification/fix hint for `warning` findings
  - `remediation_ref`: Canonical pointer into `aude-skills` (ADR / Skill / reference path)

## Agent Harness Protocol (Mandatory)

A `guard` block (a blocking non-zero exit; `guard check` reports rule violations and invalid/unreadable rule or waiver config with exit code `1`) is **proof of unretired technical debt** in the repository, never an external obstacle or an optional warning. `guard` acts as an execution harness that directs agents to follow `aude-skills` autonomously:

1. **Follow the rule when in doubt**: Never rationalize a block as a "possible rule bug" or conservative false positive; lean toward satisfying the rule.
2. **Fix autonomously, never punt to the user**: On `exit 1`, the agent MUST fix every blocking violation immediately (including pre-existing files), stage the fixes, and re-run `guard check` with the same target/flags until `exit 0`. Do NOT return the decision to the user, pause to wait for another agent, or defer to a follow-up PR. Only if fixing a violation itself triggers `AG-GATE-002` (protected gate-defining surface without authorization), keep the gate blocked and request explicit authorization for that specific surface edit rather than bypassing the gate. When the blocking violation is on a committed diff (e.g. AG-GATE-001 over `base..HEAD`), staging the fix does not change that diff: commit (or amend) the fixes into a new candidate containing them, then re-run `guard check` with the same target/flags against the updated candidate. Exception — frozen release candidates: when the candidate's scope/SHA is frozen by the release procedure ([adaptive-release-batching.md](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/references/adaptive-release-batching.md), ADR-0032), do not refresh the candidate unilaterally: report the blocking violation and obtain an explicit unfreeze or re-scope from the release coordinator first, then create the replacement candidate and re-run **all** required release gates on the changed SHA — evidence gathered for the previous SHA does not validate the replacement. Repairs to malformed or unreadable guard rule / waiver configuration are NOT escape hatches: fixing such config to restore the documented fail-closed behavior is required (see the fail-closed clause above), as long as the repair preserves rule semantics and does not weaken any rule; edits to AG-GATE-002-protected surfaces still require explicit authorization.
3. **Forbidden escape hatches**: `--no-verify`, `--emit-baseline` / baseline recording, adding `waivers:` to `quality-profile.yaml` without an explicit user-approved Issue, or editing/weakening guard rules (semantics-preserving repairs of malformed or unreadable rule / waiver configuration are not rule edits; see item 2).
4. **Warning / Hint (`required: false`) handling**: Warnings keep `exit 0`. Inspect findings in touched files, fix genuine defects autonomously, and proceed without asking the user if intentional.
5. **Required CLI harness output**:
   - On any blocking failure (every blocking non-zero exit — `guard check` emits `1` for rule violations and invalid/unreadable rule or waiver config): emit an `[AGENT HARNESS — ACTION REQUIRED]` directive block in text output and a `"harness"` object (`action: "fix_and_rerun"`, `forbidden: [...]`) in `--format json`.
   - On warning-only runs (`exit 0` with warnings): emit an `[AGENT HINT]` directive block in text output and `"harness"` (`action: "inspect_and_proceed"`) in `--format json`.

## Waiver contract (`AG-WAIVER-001`)

Waivers are accepted **only** for rules marked Waiver-eligible below, and only when declared with all required fields:

- `rule_id`: Target Rule ID (must be waiver-eligible)
- `reason`: Concrete technical justification
- `issue`: Tracking GitHub Issue reference (`owner/repo#number`)
- `expires`: ISO-8601 date (`YYYY-MM-DD`); expired dates MUST fail closed

## Rule ID registry

### 1. CI Routing, Gate Honesty & Waiver ([`quality-gate`](../SKILL.md))

| Rule ID | Target | Violation (Fail) condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- |
| `AG-CI-001` | `.github/workflows/*.yml` | PR-triggered workflow neither delegates to the common CI router nor applies `base_ref` branching / diff scope (`fast` / `changed`), unconditionally running `integration` / E2E equivalents | Allowed (issue + expiry) | [verification-stage-placement.md](verification-stage-placement.md), ADR-0038 |
| `AG-CI-002` | `quality-profile.yaml` | Missing mandatory lane declarations (`fast`, `integration`) or referenced task/script does not exist in the repository (`mise.toml` / `package.json` / `scripts/`) | Not allowed | [verification-stage-placement.md](verification-stage-placement.md), ADR-0038 |
| `AG-CI-003` | `.github/workflows/*.yml` | PR-triggered workflow omits `concurrency` with `cancel-in-progress: true` | Allowed (issue + expiry) | [verification-stage-placement.md](verification-stage-placement.md), ADR-0038 |
| `AG-CI-004` | `.github/workflows/*.yml` | Workflow honesty defect: `pull_request` uses `actions/checkout` without explicit `ref:` when referencing `GITHUB_HEAD_REF`, omits `timeout-minutes` on jobs, or duplicates full `push` + `pull_request` triggers without branch scoping | Allowed (issue + expiry) | [gate-honesty.md](gate-honesty.md), ADR-0036 |
| `AG-GATE-001` | Diff (`base..HEAD`) / configs / tests | Gate weakening: deleting required checks, unjustified exclusion from CI/lint/typecheck scope, or newly adding test `skip` / lint-disable directives without justification comment or valid waiver | Not allowed (per-item waiver only) | [gate-honesty.md](gate-honesty.md), [harness-enforcement.md](harness-enforcement.md) |
| `AG-GATE-002` | Diff (`base..HEAD`) | Unapproved modification to protected gate-defining surfaces (`.github/workflows/**`, `quality-profile.yaml`, `REVIEW.md`, `.claude/settings*.json`, `CODEOWNERS`) without explicit authorization/waiver | Allowed (issue + expiry) | [harness-enforcement.md](harness-enforcement.md), [review-policy.md](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/references/review-policy.md) |
| `AG-WAIVER-001` | `waivers` declarations | Missing `rule_id` / `reason` / `issue` / `expires`, invalid/expired `expires` date, or waiver applied to a non-waivable rule | Not allowed | ADR-0038 |

### 2. Language & Runtime Boundaries ([`quality-gate`](../SKILL.md) / ADR-0001 §11)

| Rule ID | Target | Violation (Fail) condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- |
| `AG-PY-001` | Diff (`A`/`C`/`R` files) | Newly added or renamed `.py` / `.pyw` / `.pyi` file or Python shebang (`python*` / `pypy*`) without a valid `.config/python-exceptions.json` entry backed by an Accepted project-local ADR | Not allowed (uses `.config/python-exceptions.json` + Accepted ADR) | [python-guard.md](python-guard.md), ADR-0001 §11 |

### 3. Evidence Lifecycle & Media Assets ([`quality-gate`](../SKILL.md), [`onboarding`](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/SKILL.md))

| Rule ID | Target | Violation (Fail) condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- |
| `AG-MEDIA-001` | Tracked repository files | Committed `.png`, `.bmp`, `.tiff`, or `.gif` raster assets not explicitly listed in `.config/media-exceptions.json` with justification (default durable formats: `.webp`, `.svg`, `.avif`, `.mp4`) | Not allowed (uses `.config/media-exceptions.json`) | [evidence-and-media-lifecycle.md](evidence-and-media-lifecycle.md) |
| `AG-TMP-001` | Tracked files & `.gitignore` | Committed files under `.tmp/**` or ad-hoc root scratch/evidence dirs (`evidence/`, `verification/`, `logs/`, `smoke/`, `eval/`, `captures/`) or dated plan/sprint memos; or `.tmp/` missing from `.gitignore` | Allowed (issue + expiry for release-scoped exceptions) | [evidence-and-media-lifecycle.md](evidence-and-media-lifecycle.md), [temporary-artifacts.md](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/references/temporary-artifacts.md) |

### 4. Secrets & Plaintext Materialization ([`secrets-management`](https://github.com/rebuildup/aude-skills/blob/main/skills/secrets-management/SKILL.md))

| Rule ID | Target | Violation (Fail) condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- |
| `AG-SEC-001` | Tracked files & `.gitignore` | Committed plaintext secret files (`.env`, `.env.local`, `.env.*.local`, `*.pem`, `*.key`, `id_rsa`, `credentials.json`; excluding `.env.example` / `.env.schema`) or missing `.env` ignore rules in `.gitignore` | Not allowed | [secrets-management](https://github.com/rebuildup/aude-skills/blob/main/skills/secrets-management/SKILL.md) |
| `AG-SEC-002` | Staged diff / tracked files | High-confidence hardcoded secret tokens, API keys, or private-key headers detected in staged changes | Not allowed | [secrets-management](https://github.com/rebuildup/aude-skills/blob/main/skills/secrets-management/SKILL.md) |

### 5. Skill Lock & single-forge Source of Truth ([`skill-selection`](https://github.com/rebuildup/aude-skills/blob/main/skills/skill-selection/SKILL.md), [`github-delivery`](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/SKILL.md))

| Rule ID | Target | Violation (Fail) condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- |
| `AG-SKILL-001` | `skills-lock.json`, `.agents/skills/`, `.gitignore` | Malformed `skills-lock.json`, unrecorded vendoring of external skill files/scripts outside declared lock/ignore boundaries, or missing `.gitignore` alignment for `--gitignore`-installed external skills | Allowed (issue + expiry) | [skill-selection](https://github.com/rebuildup/aude-skills/blob/main/skills/skill-selection/SKILL.md) |
| `AG-SOT-001` | Repo files & Markdown | Reintroduction of retired tracker SoT configs (per [single-forge source of truth](https://github.com/rebuildup/aude-skills/blob/main/docs/specs/github-only-source-of-truth.md)) or broken local relative Markdown links | Allowed (issue + expiry for intentional fixture files) | [github-delivery](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/SKILL.md), ADR-0037 |

### 6. Worktree & Build-Cache Hygiene ([`worktree-workflow`](https://github.com/rebuildup/aude-skills/blob/main/skills/worktree-workflow/SKILL.md), [`resource-efficiency`](https://github.com/rebuildup/aude-skills/blob/main/skills/resource-efficiency/SKILL.md))

| Rule ID | Target | Violation (Fail) condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- |
| `AG-WT-001` | `.worktreeinclude`, `mise.toml`, Cargo configs | `.worktreeinclude` exposes `.env` / secret files or broad unsafe globs; or Rust workspace with worktree tooling lacks `worktree:setup`/`teardown` or Cargo target-dir isolation | Allowed (issue + expiry) | [worktree-workflow](https://github.com/rebuildup/aude-skills/blob/main/skills/worktree-workflow/SKILL.md) |

### 7. False-Green Syntax & Test Quality Hints ([`quality-gate`](../SKILL.md) §14, [`correctness-assurance`](https://github.com/rebuildup/aude-skills/blob/main/skills/correctness-assurance/SKILL.md))

| Rule ID | Severity (`required`) | Target | Violation / Hint condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- | --- |
| `AG-GATE-003` | `error` (`true`) | Workflows, shell scripts, `mise.toml`, test files | False-green / exit-swallow patterns: `\|\| true`, `\|\| :`, `; exit 0` on validation steps, `--passWithNoTests`, or focused test leftovers (`.only(`) | Allowed (issue + expiry) | [quality-gate](../SKILL.md) §14, [gate-honesty.md](gate-honesty.md) |
| `AG-TEST-001` | `warning` (`false`, hint) | Test files (`*integration*`, `*e2e*`, `*contract*`, tests) | Pre-commit hint for test-quality smells: mock-heavy integration/E2E tests without real boundary calls, assertionless test blocks, or empty `catch {}` swallowing failures | N/A (warning) | [quality-gate](../SKILL.md) §2/§14, [correctness-assurance](https://github.com/rebuildup/aude-skills/blob/main/skills/correctness-assurance/SKILL.md) |

### 8. Onboarding Placement, Context Budget & Portability ([`onboarding`](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/SKILL.md), [`policy-evaluation`](https://github.com/rebuildup/aude-skills/blob/main/skills/policy-evaluation/SKILL.md), [`sandbox-runtime`](https://github.com/rebuildup/aude-skills/blob/main/skills/sandbox-runtime/SKILL.md))

| Rule ID | Severity (`required`) | Target | Violation / Hint condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- | --- |
| `AG-DOC-001` | `warning` (`false`, hint) | `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` | Pre-commit hint when always-on root contract files exceed recommended context-budget threshold or contain hand-maintained full-repo file indexes | N/A (warning) | [policy-evaluation](https://github.com/rebuildup/aude-skills/blob/main/skills/policy-evaluation/SKILL.md), [onboarding](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/SKILL.md) §2–3 |
| `AG-DOC-002` | `error` (`true`) | `docs/adr/`, root docs & configs | Violation of canonical placement: malformed ADR filename outside `docs/adr/ADR-<number>[-<slug>].md` (optional slug: lowercase ASCII kebab-case; one canonical ADR per number — the slug is not an identifier for a distinct decision), duplicated root docs (`README.md`/`AGENTS.md` copies), or ad-hoc root config files outside `.config/<capability>.json` | Allowed (issue + expiry) | [onboarding](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/SKILL.md) §2 |
| `AG-PORT-001` | `error` (`true`) | Tracked source, configs, workflows, tests | Hardcoded machine/user-specific absolute paths (`/Users/<user>/`, `/home/<user>/`, `C:\Users\<user>\`) leaking local environment state | Allowed (issue + expiry for fixture strings) | [onboarding](https://github.com/rebuildup/aude-skills/blob/main/skills/onboarding/SKILL.md) §1, [sandbox-runtime](https://github.com/rebuildup/aude-skills/blob/main/skills/sandbox-runtime/SKILL.md) |

### 9. Harness Enforcement, Supervisor Boundary & Non-Interference ([`supervisor-boundary`](https://github.com/rebuildup/aude-skills/blob/main/skills/supervisor-boundary/SKILL.md), [`debug-execution`](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md), [`non-interference-execution`](https://github.com/rebuildup/aude-skills/blob/main/skills/non-interference-execution/SKILL.md), [`herdr-runtime`](https://github.com/rebuildup/aude-skills/blob/main/skills/herdr-runtime/SKILL.md))

| Rule ID | Severity (`required`) | Target | Violation / Hint condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- | --- |
| `AG-HARNESS-001` | `error` (`true`) | `.claude/hooks/**`, `.claude/settings*.json` | Stop hook using `exit 1` (swallowed) or empty stdout instead of `exit 2` contract, or Supervisor settings weakening/removing `Edit`/`Write`/arbitrary shell deny rules | Allowed (issue + expiry) | [harness-enforcement.md](harness-enforcement.md), [supervisor-boundary](https://github.com/rebuildup/aude-skills/blob/main/skills/supervisor-boundary/SKILL.md) |
| `AG-EXEC-001` | `warning` (`false`, hint) | Scripts, tests, automation configs | Pre-commit hint for unbounded waits (`herdr agent prompt` without `--timeout`, unbounded `sleep`/`while` loops) or foreground GUI takeover APIs (`osascript` activate, `xdotool`, `pyautogui`) | N/A (warning) | [debug-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md), [non-interference-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/non-interference-execution/SKILL.md), [herdr-runtime](https://github.com/rebuildup/aude-skills/blob/main/skills/herdr-runtime/SKILL.md) |

### 10. Dependency Pinning & Security Audit Hints ([`security-maintenance`](https://github.com/rebuildup/aude-skills/blob/main/skills/security-maintenance/SKILL.md), [`security-audit`](https://github.com/rebuildup/aude-skills/blob/main/skills/security-audit/SKILL.md))

| Rule ID | Severity (`required`) | Target | Violation / Hint condition | Waiver | Canonical ref |
| --- | --- | --- | --- | --- | --- |
| `AG-DEP-001` | `warning` (`false`, hint) | `mise.toml`, lockfiles, `.github/workflows/*.yml` | Pre-commit hint for unpinned tool versions (`"latest"` in `mise.toml`), missing lockfile alongside manifest, third-party GitHub Actions pinned to mutable branch (`@main`/`@master`), or missing workflow `permissions:` | N/A (warning) | [security-maintenance](https://github.com/rebuildup/aude-skills/blob/main/skills/security-maintenance/SKILL.md), [quality-gate](../SKILL.md) §8 |
| `AG-SEC-003` | `warning` (`false`, hint) | Staged source & scripts | Pre-commit security hint for high-risk patterns (`eval(`, unsanitized shell interpolation, `dangerouslySetInnerHTML`, `chmod 777`, `--no-verify`, plaintext `http://` external endpoints) pointing to [`security-audit`](https://github.com/rebuildup/aude-skills/blob/main/skills/security-audit/SKILL.md) | N/A (warning) | [security-audit](https://github.com/rebuildup/aude-skills/blob/main/skills/security-audit/SKILL.md) |

## Source native CI enforcement (#375, guard #184)

For an explicitly adopted native project use the [locked delivery contract](https://github.com/rebuildup/aude-skills/blob/20c129cdf6ae4eab706b3de3d99819e18e7dfff0/skills/github-delivery/references/native-ci.md).
GitHub YAML requirements and diagnostics continue unchanged on GitHub.
Apply the following controls cumulatively. No waiver, severity reduction or new baseline.

- AG-CI-001 requires both tracked ticket and freeze lanes. Bind verify/ticket to the
  exact release and reviewed scope, freeze/quality to main with full suite and smoke.
  Unknown scope requires full verification or refusal. Never omit tests to get green.
- AG-CI-004 accepts only the supported static pull request declarations with a single
  pinned shared producer and matching lock. Reject dynamic code, alternate triggers,
  wrong job or base, inline success, missing or stale imports and malformed bindings.
  The scanner reads index blobs without executing the workflow. The reviewed plan,
  verified module bytes, allowed producer, extra checkout, immutable tool hashes and
  actual service protection remain separate runtime requirements.
- AG-GATE-001 and AG-GATE-002 protect deletion and changes of tracked Source gate
  inputs relative to the comparison base. Treat gate, scope, tests and authority
  changes as review boundaries. Never accept skipped, swallowed, stale or absent
  checks. Inspect exit status as well as diagnostics. Never cache a verdict.
- The trusted runner matches event head to checkout, clean index tree and reachable
  exact base. The coordinator independently rechecks base, head, review, required
  jobs, conversations, freeze, permissions and branch rules. Invalidate evidence
  on any change including stack sync, rerun or pin drift. Require a new review
  and evaluation for the new tuple. Service approvals are additional to independent
  review. A main integration always requires a current explicit decision.
