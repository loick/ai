---
name: pr
description: Use when asked to open, create, or publish a pull request ("fais une PR", "ouvre une draft"), or write a PR description. Run PR Flow for publication only.
---

# Create and hand off

For a writing-only request, use the description guidance below and return Markdown. Do not push, create a ticket, publish or register a watcher.

For publication, run from the target repository. Use `pr-flow config show --effective` to see the defaults. Clarify publication intent if missing. Honor draft by default. Only select ready or auto-merge on explicit instruction or configured policy. Do not start a parallel watcher.

1. For a batch, run `pr-flow checkpoint` before starting each subsequent item. Inspect priority work globally. Finish pending corrections first, never duplicate work already claimed. Check lessons only for the current initiative. Surface recurring problems that change the migration strategy before proceeding. Waiting on CI or another human alone never stalls the batch.
2. Implement the authorized change. Commit only intended files, respecting repository hooks. Leave routine lint and type checking to those hooks. Use a fresh branch or worktree per PR. A dependent branch uses its actual parent as base.
3. Follow the pr-review skill locally. Include intent, acceptance criteria, constraints, rejected approaches and non-goals. Keep the same base throughout. Stop for unresolved decisions.
4. Resolve Linear work as described below, then write the public body using the description guidance.
5. Run `pr-flow create --base origin/main --title TITLE --body BODY --mode draft` with the actual base and policy. Pass the entire Markdown body as one safely quoted argument, preserving line breaks and backticks. Pass `--session` if known and `--stack OWNER/REPO#N` for dependencies. Confirm registration with `pr-flow status --json`. If GitHub creation succeeded but registration failed, use watch on the existing PR.
6. Return the URL. From now on route changes through `pr-flow request OWNER/REPO#N TEXT`. Take over only explicitly. Never continue editing this branch behind the watcher.

At a checkpoint inspect any proposals for unrelated fixes. In automatic mode for the current trusted repository, check for duplicates in GitHub and Linear, confirm a reproducible cause on trunk and start a separate pr-flow-fix/ branch in an isolated worktree. Run the same review and publication flow for a draft. Link the original PR. Skip the automatic step when the original is already a corrective PR, an equivalent fix exists, the cause is uncertain or the change involves an architectural decision. Otherwise present the proposal for approval.

## Linear

Use the effective repository settings. Keep a stable `--initiative` across related PRs. Check for existing tickets before creating any, including on retries after a partial failure.

When `linear.mcp` is true, the skill handles Linear through the host's MCP connection. Require `linear.enabled` to be false to prevent a second lookup by the CLI.

- Verify an issue from the request or branch with `get_issue`. Otherwise use `list_issues` in `linear.team` to find matching work. Stop before publication if the match is ambiguous or MCP fails.
- When ticket creation is authorized, use `save_issue` for missing work. For an initiative, reuse or create its parent and follow `linear.strategy`. With `create_subissues`, use one child per branch. With `reuse_parent`, link the parent. In `manual` mode, only link an existing issue.
- Include the verified issue URL once in the PR body and follow the repository's title convention. Omit `--ticket` and `--parent`. If a required issue is missing, resolve it before publishing.

With only `linear.enabled` set to true, let the CLI handle Linear. Pass an existing issue via `--ticket` and a known initiative parent via `--parent`.

## Writing the PR description

Read the diff against the actual base. Follow the repository's PR template, language and required checkboxes. Map the following content into its sections without repeating headings. Otherwise use the three headings below. Use domain terms from GLOSSARY.md if available. Keep private review notes, raw logs, credentials and customer data out of the public body.

### Summary

Lead with the problem and the observable change. For a refactor, state which behavior stays the same. Add a compact visual only when it explains the change faster than prose. Use a short diff for a changed contract, pseudocode for a decision, a tree for ownership or a sequence diagram for interactions. Omit unrelated detail.

### Evidence

Compare the same scenario before and after. For UI work, prefer paired screenshots at the same viewport when available. For behavior, cite a concrete test, command result or sanitized input and output. Distinguish observed results from expectations. If evidence is missing, say what remains unverified and give a reproducible check. Never claim an unobserved failure, a passing hook or green CI.

### Merge Danger

Explain who or what can break and how far the impact extends. State whether reverting the code restores the previous behavior. For persistent data changes, external effects or dependent PRs, describe rollout order, monitoring and recovery steps where relevant. Keep this to one sentence for a genuinely low-risk change.

Adapted from [Matt Pocock's PR guidance](https://github.com/mattpocock/skills/tree/main/skills/engineering/pr) and [Dex Horthy's show-me](https://github.com/humanlayer/skills/tree/main/plugins/show-me/skills/show-me).
