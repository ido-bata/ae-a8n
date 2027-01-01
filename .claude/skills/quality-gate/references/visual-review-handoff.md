# Visual/native review handoff — decision-ready evidence

This reference refines the existing [`quality-gate`](../SKILL.md) Skill for **user-visible UI, interaction and native-app changes**. It does not add a universal gate to mechanical or nonvisual changes. Project-local quality profile and applicable design/spec remain the authority for what must be verified.

## Desired outcome

A reviewer should be able to determine:
1. which stated requirement and design reference each changed screen or interaction is supposed to satisfy;
2. which actual build/source snapshot and environment produced the displayed result;
3. what passed, failed or was not verified;
4. which consequential **product/design judgment**, if any, still requires a human decision.

The handoff is an index of reviewable evidence, not a replacement for actual evidence or a new implementation/spec source of truth.

## Separate four Quality Floor concerns

For user-visible UI changes, keep these four verification layers explicit and never conflate them (derived from Experiment 0 / 1B baseline & quality-floor trials):

1. **Verification friction reduction**: Prefer a single project-local verification entry point (wrapping the repo's existing server, browser/runtime, viewport captures, and basic DOM/error checks) over ad-hoc per-task shell scripts, which frequently fail or get abandoned. Keep the script project-specific — do not standardize a universal Playwright bundle or generalized runner.
2. **Final-revision freshness**: Verification evidence must match the **final** post-edit source SHA/build. Never carry over screenshots or DOM checks captured before a final CSS/HTML/JS tweak; re-run verification after the last edit and verify SHA/build freshness.
3. **Mechanical check scope boundary**: Deterministic page checks (document-level horizontal overflow including below-the-fold, console/page/network errors, broken media, interactive assertions) are reliable for page-level breakage and runtime regressions, but **do not prove** absence of local container clipping (e.g., primary commands cut off inside `overflow-x: auto` boxes on mobile), low-contrast invisible chart bars, or non-proportional visual scales.
4. **Independent cold visual review**: Even when deterministic checks pass and the generating actor visually inspects its own screenshots, self-inspection has systematic blind spots. Distinguish self-check from independent cold review; reserve independent review (e.g., [`visual-review`](https://github.com/rebuildup/design-skills/blob/v0.7.0/skills/visual-review/SKILL.md) / `agent review`) for meaningful visual surfaces and release-candidate freezes rather than forcing full-matrix review on trivial fixes.

## Select the minimum meaningful coverage

Compile the scope from changed UI states, affected user journeys, layout constraints, platform risks and explicit acceptance criteria. Prefer focused regression evidence for changed surfaces and representative critical paths over a full screenshot dump. Cover relevant interactive states (loading, empty, error, input focus, accessibility, transitions), not only the idle default screenshot. Do not infer Windows-native validation from WSL, macOS, CI success or a remote terminal connection. When a project has a canonical design artifact (e.g., a design file with node identities), reference that version and the affected nodes; do not quietly treat an unapproved redesign as a matched implementation.

## Automated screenshot review (when the project provides one)

A project may ship an automated screenshot reviewer (e.g., dotfiles `agent review run`). Use it as a verification aid inside the same handoff — never as a replacement for the record or for human acceptance.

- **Local scope (during development):** run it on the changed surfaces/states only, under the same capture conditions as the handoff evidence.
- **Freeze / release-candidate scope:** run the wider representative matrix the project quality profile defines; do not add a full-matrix run to every small change.
- **Spec:** reuse the canonical spec shipped with the project's [`visual-review`](https://github.com/rebuildup/design-skills/blob/v0.7.0/skills/visual-review/SKILL.md) skill (design-skills [`skills/visual-review/references/agent-review-spec.md`](https://github.com/rebuildup/design-skills/blob/v0.7.0/skills/visual-review/references/agent-review-spec.md)); do not copy prompts per project or per ticket.
- **Findings:** keep the `[defect]` / `[spec-mismatch]` / `[suggestion]` classes. Suggestions are not defects and must not become fix tickets by themselves.
- **Verdict:** `approve` covers only the reviewed images and spec for that run. It is not whole-product quality assurance and not human acceptance.
- **Evidence:** record model ID, spec version (`specSha256`), input images, findings, and quota consumption together with the result JSON.
- **Unknowns:** capture artifacts (broken-image icons, consent overlays), insufficient image coverage, and uncertain model verdicts are `unverified`, never `pass`.

## Minimal review record

An individual record or its aggregate manifest identifies:
- **scope:** Issue/acceptance criterion, changed state/interaction and its design/spec URI and revision or node identity;
- **candidate:** source SHA or immutable digest, actual runnable build/package identity and dependency/version constraints where they matter;
- **environment:** OS, native/CI/emulated class, app version, window/viewport/resolution/DPI or device state, and verification tool/method;
- **evidence:** actual screenshot/video/log/interactions and reproducible action, along with observed result;
- **verdict per claim:** `pass`, `fail`, `unverified` or `not-applicable`, with an explanation for unknowns or omissions;
- **differences and risk:** concrete mismatch and affected behavior or visual invariant, with exact evidence links;
- **human decision:** a *single concrete question* when required, supporting evidence and proposed default, plus downstream consequence.

The reviewer-facing summary should lead with changed/failed/unverified items and the few unresolved decisions. Keep full evidence accessible, but do not require a human to open every artifact just to discover missing verification. Report facts, agent aesthetic evaluation, and user-owned preference decisions separately.

## Review sequence

1. Implementation/verification actor builds the candidate and captures evidence on an applicable environment using the admitted route in [debug-execution](https://github.com/rebuildup/aude-skills/blob/main/skills/debug-execution/SKILL.md). A screenshot or real-device requirement does not authorize foreground takeover or an unapproved alternative GUI method. If the designated qualified default cannot capture the required evidence, mark that property BLOCKED/NOT_RUN, not pass, and continue independent evidence collection. Never invent screenshots, procedures, model observations or platform identity.
2. Deterministic checks (e.g., navigation, layout invariants, critical E2E, expected controls) run where tooling supports them. A similarity score alone is not proof of functional or aesthetic quality.
3. A separate cold reviewer compares the *actual candidate* to the approved design/spec and acceptance criteria when execution profile requires independent review. Reviewer verdict must be evidence-backed; self-grading or an unsupported `APPROVED` is not enough.
4. Automatically repair clear implementation mismatches within agreed scope, then regenerate evidence for the modified SHA/build. Do not silently change a signed-off design to make a diff green.
5. Escalate only a material unresolved direction/trade-off, required physical interaction, safety/authority boundary, or product acceptance that automation cannot verify. Present a focused question and the relevant artifacts.
6. Record decision under the canonical Issue/design/ADR surface when it changes requirements. Ticket integration and release authorization remain separate as defined in [`github-delivery`](https://github.com/rebuildup/aude-skills/blob/main/skills/github-delivery/SKILL.md).

## Failure conditions

- Screenshots from an old SHA/build are applied to a new candidate without verifying equivalence.
- A screenshot lacks target resolution, state or platform identity.
- A design change is claimed as an implementation pass without approved reference.
- A missing real GUI/native execution is described as `pass` because CI or WSL succeeded.
- A cold review consists of a one-word approval without referencing real evidence.
- The user is asked to re-review all pages even though the tool could identify the changed and unverified surfaces.
- A subjective preference is represented as a deterministic quality signal, or the model silently decides a new product direction.

## Implementation ownership

Capture/report generators, screenshot tools, pen/design exporters, test runners, CI, OS GUI automation and storage/retention are **project-specific implementation**. Derive them from the existing quality profile and tooling; do not standardize a mandatory Playwright/Unity/Ae bundle here. Existing Issue/PR/build/artifact/evidence stores remain canonical. The review handoff may be a manifest and links on the PR; it is not required to create a new database.
