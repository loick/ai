---
name: pr-review
description: Review a published GitHub PR or a local revision, preview reviewer selection, or run an optional preflight before publication.
---

# Choose the revision

For an explicit PR number or URL use the corresponding source repository. Otherwise check the current branch with `gh pr view --json number,state`. Prefer its open PR unless local preflight was requested. Distinguish a missing PR from a GitHub access error. The watcher already reviews published revisions automatically.

## Published PR

Run `pr-flow review --pr NUMBER` in the matching repository. Use --plan for reviewer selection and --again for a requested fresh review. Respect a busy watcher and avoid duplicate work. Report the PR link, reviewed SHA, findings and any coverage gaps. Include openReviewThreads from cached results. This command is read-only. Only the watcher publishes the QA Swarm recap and verified inline threads by default. Do not start a watcher, post comments or edit code for a review request. Use pr-watch for authorized corrections in the original conversation.

## Local preflight

Identify the correct base, including a parent branch for stacks. For a watched branch use pr-watch to coordinate ownership. Use a clean, committed revision and leave routine validation to repository hooks. Do not publish from this skill.

Run `pr-flow review --base origin/main --intent TEXT --author codex` with the actual provider and base. Pass the initiative when known. Add `--plan` to inspect routing before invoking models. Include the acceptance criteria, scope exclusions, deliberate decisions and relevant project conventions. Keep secrets out of the input.

Inspect every finding against the implementation and tests. Verify the failure scenario or name a concrete maintainability improvement. Include nits. Resolve contradictions using the actual contract, and challenge unjustified complexity. For a disputed claim inspect counterexamples independently. Record an evidenced rejection with `pr-flow dismiss ID REASON --base REF`. Escalate uncertainty.

Fix confirmed findings in scope, commit through hooks and review the new revision. Validate changes against previous findings. At the round limit show remaining evidence and offer one more round via `--continue` or manual inspection. Report findings, decisions, coverage gaps and models used. No silent bypass if any required reviewer fails.
