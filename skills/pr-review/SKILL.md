---
name: pr-review
description: Run independent adaptive reviews on local committed changes before publishing with /pr. Use for a strict preflight or a review plan without posting to GitHub.
---

# Review a revision

Identify the correct base, including a parent branch for stacks. For a watched branch use pr-watch to coordinate ownership. Use a clean, committed revision and leave routine validation to repository hooks. Do not publish from this skill.

Run `pr-flow review --base origin/main --intent TEXT --author codex` with the actual provider and base. Pass the initiative when known. Add `--plan` to inspect routing before invoking models. Include the acceptance criteria, scope exclusions, deliberate decisions and relevant project conventions. Keep secrets out of the input.

Inspect every finding against the implementation and tests. Verify the failure scenario or name a concrete maintainability improvement. Include nits. Resolve contradictions using the actual contract, and challenge unjustified complexity. For a disputed claim inspect counterexamples independently. Record an evidenced rejection with `pr-flow dismiss ID REASON --base REF`. Escalate uncertainty.

Fix confirmed findings in scope, commit through hooks and review the new revision. Validate changes against previous findings. At the round limit show remaining evidence and offer one more round via `--continue` or manual inspection. Report findings, decisions, coverage gaps and models used. No silent bypass if any required reviewer fails.
