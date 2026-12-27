---
name: pr
description: Always use this skill whenever the user asks to create, open or publish a pull request, including drafts, batches and requests combined with implementation ("fais une PR", "ouvre une draft", "fix it and open a PR"). No explicit skill name is required. Use PR Flow only for publication and follow-up. For description-only requests, use this skill to return Markdown without running PR Flow.
---

# Create and follow a PR

For a writing-only request, use the description guidance below and return Markdown. Do not push, create a ticket, publish or register a watcher.

Use PR Flow exclusively for PR creation and follow-up in every repository. Start this workflow as soon as the request includes publication, even if the changes are already committed. If PR Flow is unavailable or blocked, report the blocker and stop publication. Never fall back to another creation tool, CLI or API. If creation may have succeeded, check for an existing PR before retrying.

For publication, run from the target repository. Check `pr-flow config show --effective`. Default to `ready` for an ordinary PR request. PR Flow opens a draft and marks it ready for review once review and CI requirements pass. A mode explicitly requested by the user takes precedence over a configured lifecycle policy, which takes precedence over this skill’s default. If the effective mode is `draft`, check whether a configuration file or profile explicitly sets it before treating the CLI fallback as policy. Use `auto-merge` only when explicitly requested or configured. Do not start a parallel watcher.

When the user authorizes automated PR follow-up, carry that scope into pr-watch in this session. It covers in-scope corrective pushes, public replies to reviews and resolution of handled threads on those PRs. Do not request the same permission again per PR, reviewer or round. Honor narrower instructions, publication-only requests and host approval requirements. Separate PRs and merging require their own authorization.

When planning implementation, aim for one coherent decision per PR and under 600 changed lines (additions plus deletions, excluding generated output) for both AI and human review. For larger or mixed changes, propose a split before coding. Keep behavior and tests together. Use a stack for dependent changes, each safe to merge in order. Only publish the PRs the user authorized.

Before coding, register the intended work on the local board. For a known series, run `pr-flow plan --initiative NAME "First title" "Second title"` once with all authorized batch titles in order. Keep the returned IDs. Use one stable initiative name across the whole series, including after a restart. If the split is unknown, record only the current item with `begin --initiative NAME --title TITLE`. Keep that name for subsequent items. Planning never creates tickets, branches or PRs.

## One implementation agent per PR

When delegation is available and permitted, assign one subagent to each PR that needs code changes, including a single PR. Follow the delegation rules in pr-watch. Run `pr-flow begin` from the parent checkout before handing off the branch. Once the worker has finished writing, publish from its checkout in the original session. PR Flow watches from the parent and releases the worker checkout unless another active task needs it. For initial implementation, give the worker its own unlocked worktree and branch, scope, acceptance criteria, base, constraints and relevant lessons. It implements, tests and commits locally under step 2. For every correction, including the first assignment on an existing PR, use the checkout selected by pr-watch step 3. Keep its handle with the work item, then associate it with the published PR for later rounds. Skip creating a worker for an already committed change until a correction needs one.

## Parallel development

Default to one active item per repository and initiative through merge or closure. Count development and all tracked PRs, including drafts, CI, review, merge queue, blocked, paused and takeover. Publishing never frees a slot. Never pause, drop, unwatch or rename work to make room.

When the user requests parallel PRs ("en //", "en parallèle", "in parallel"), run `pr-flow limit N --initiative NAME` before starting. Use the requested maximum, or two if unspecified. Persist changes only on explicit instruction. A request to return to sequential work sets N to one. If already at or above the limit, service existing PRs first. Refill only available slots. Honor stricter merge prerequisites and dependencies. If delegation is unavailable or prohibited, work sequentially within the same ceiling.

- The original session plans once and runs steps 1–2 through `begin` for each eligible item. Pick independent items in plan order. Use pr-watch to dispatch independent corrections to their saved workers before waiting for any one result. Serialize overlapping edits and wait for a dependent item's parent to be published with a usable base. Honor any explicit merge prerequisites.
- As each worker finishes, verify its branch, SHA and diff in that worktree. The original session performs steps 3–6 there, including publication and session binding. Keep blocked work isolated. Before refilling each slot, run step 1 and drain actionable corrections in the original session. Keep other active builds running. A completed build retains its slot after publication.
- Keep one watcher. Use step 7 for the whole session once no builds are running or eligible. Recheck dependent work when a parent progresses.

## Publication workflow

1. For a batch, run `pr-flow checkpoint --initiative NAME` before starting each subsequent item. If origin lists tasks, follow pr-watch and run pr-flow next in this session before the next batch. Never claim a different conversation’s PR. Use the same session throughout. Check lessons only for the current initiative. Surface recurring problems that change the migration strategy before proceeding. Start new work only when build is true and capacity.available is positive. While full, run `pr-flow wait --initiative NAME` in the original session, then recheck the checkpoint when a slot opens. If only manual actions remain, report them and stop without polling.
2. Immediately run `pr-flow begin ID --branch BRANCH --author PROVIDER` for the selected item. For a single PR replace ID with `--title "Short public-safe title"`. Use the intended feature branch, even if it has yet to be created, and pass `--session` when known. Work on that same branch. Implement the authorized change. Commit only intended files, respecting repository hooks. Leave routine lint and type checking to those hooks. Use a fresh branch or worktree per PR. A dependent branch uses its actual parent as base.
3. Read the effective review.timing. With the default after-publication policy, publish the committed draft immediately without a local AI review. For before-publication or an explicit preflight request, follow the pr-review skill locally first. Prepare a private handoff covering intent, acceptance criteria, constraints, rejected approaches and non-goals. Keep the same base throughout. Stop for unresolved decisions.
4. Resolve Linear work as described below, then write the public body using the description guidance.
5. Run `pr-flow create --base origin/main --title TITLE --body BODY --intent HANDOFF --author PROVIDER --mode MODE` with the actual base and the mode selected above. If an implementation worker exists, pass `--worker HANDLE` with its resumable identifier from the host. Keep it out of public content. When the host supplies a session ID automatically, verify the saved worker with `pr-flow show OWNER/REPO#N` after publication. If missing, run `pr-flow bind OWNER/REPO#N --worker HANDLE` in the originating conversation. Pass `--mode ready` by default. Pass the entire Markdown body as one safely quoted argument, preserving line breaks and backticks. Pass `--session` if known and `--stack OWNER/REPO#N` for dependencies. Confirm registration with `pr-flow status --json`. If GitHub creation succeeded but registration failed, use watch on the existing PR.
6. Give the user the URL immediately in a progress update. Check that the watcher is running and the PR is linked. Use `pr-flow bind OWNER/REPO#N` only from the originating conversation if registration lacked a session. If PR Flow cannot detect the session, pass the stable conversation ID via --session throughout. Never guess an ID from a branch or worktree.
7. Coordinate corrections here through pr-watch. Dispatch every authorized intervention to the PR’s implementation agent, including diagnosis without code changes. For a single PR or after the last batch, run `pr-flow wait` once for all this session’s PRs in the foreground without --timeout. Keep the same terminal command alive across tool yields. The default wait extends through long CI and reviews. When it returns actionable work, run `pr-flow next`, handle the task, then check for other tasks before waiting again. During a series, dispatch pending work at the next safe checkpoint while independent builds continue. If the user only wants publication, explicitly wants to move on, or asks to stop, respect that. Only the original session waits for PR Flow. If the host ends the command unexpectedly, check session state and resume the wait for active CI or review unless interrupted by the user. Respect explicit time limits. Do not busy-poll or claim a closed chat will wake up.

At a checkpoint inspect any proposals for unrelated fixes. In automatic mode for the current trusted repository, check for duplicates in GitHub and Linear, confirm a reproducible cause on trunk and start a separate pr-flow-fix/ branch in an isolated worktree. Run the same review and publication flow for a draft. Link the original PR. Skip the automatic step when the original is already a corrective PR, an equivalent fix exists, the cause is uncertain or the change involves an architectural decision. Otherwise present the proposal for approval.

## Large reviews

PR Flow stages verified inline findings in one pending review and submits one recap after checking every thread. The defaults are 15 comments per batch and two seconds between batches. Check `review.batch_size` (1–20) and `review.batch_delay_seconds` (1–3600) in the effective configuration. These settings are independent of the diff budget. One request may carry many comments. Count pre-triage observations, retained findings and write attempts separately.

If publication stalls, inspect `pr-flow status --json`, `pr-flow activity OWNER/REPO#N` and the delivery state in `pr-flow show OWNER/REPO#N` privately. Follow pr-watch for recovery. Keep the existing watcher and wait through any GitHub deadline. Never post another review, reset a limit or switch to private review to clear a publication error. Only use private review when authorized.

## Linear

Use the effective repository settings. Keep a stable `--initiative` across related PRs. Check for existing tickets before creating any, including on retries after a partial failure.

A connected MCP alone does not enable ticket creation. When `linear.mcp` is true, the skill handles Linear through the host's MCP connection.

- Verify an issue from the request or branch with `get_issue`. Otherwise use `list_issues` in `linear.team` to find matching work. Stop before publication if the match is ambiguous or MCP fails.
- When ticket creation is authorized, use `save_issue` for missing work. For an initiative, reuse or create its parent and follow `linear.strategy`. With `create_subissues`, use one child per branch. With `reuse_parent`, link the parent. In `manual` mode, only link an existing issue.
- Include the verified issue URL once in the PR body and follow the repository's title convention. The CLI requires a matching Linear URL in MCP mode. If an issue is missing in manual mode, ask for a ticket before publishing.

## Writing the PR description

Read the diff against the actual base. Follow the repository's PR template, language and required checkboxes. Map the following content into its sections without repeating headings. Otherwise use the three headings below. Use domain terms from GLOSSARY.md if available. Keep private review notes, raw logs, credentials and customer data out of the public body.

### Summary

Lead with the problem and the observable change. For a refactor, state which behavior stays the same. Add a compact visual only when it explains the change faster than prose. Use a short diff for a changed contract, pseudocode for a decision, a tree for ownership or a sequence diagram for interactions. Omit unrelated detail.

### Evidence

Compare the same scenario before and after. For UI work, prefer paired screenshots at the same viewport when available. For behavior, cite a concrete test, command result or sanitized input and output. Distinguish observed results from expectations. If evidence is missing, say what remains unverified and give a reproducible check. Never claim an unobserved failure, a passing hook or green CI.

### Merge Danger

Explain who or what can break and how far the impact extends. State whether reverting the code restores the previous behavior. For persistent data changes, external effects or dependent PRs, describe rollout order, monitoring and recovery steps where relevant. Keep this to one sentence for a genuinely low-risk change.

Adapted from [Matt Pocock's PR guidance](https://github.com/mattpocock/skills/tree/main/skills/engineering/pr) and [Dex Horthy's show-me](https://github.com/humanlayer/skills/tree/main/plugins/show-me/skills/show-me).
