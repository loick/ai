---
name: pr-watch
description: Register an existing GitHub PR with the local watcher, request a correction, inspect feedback or explicitly take over an automated PR.
---

# Coordinate through the watcher

Use `pr-flow watch NUMBER --intent TEXT` in the source checkout. Add an origin session or initiative if available. Default watch can modify the PR and reply publicly. Use only for authorized follow-up. For observation alone use status.

Use `pr-flow show OWNER/REPO#N` before intervening. Send user instructions through `pr-flow request OWNER/REPO#N TEXT`. Never launch a competing writer. For stacks, inspect dependencies, handle parents first and only use restack with approval for the specific rewrite. Check each resulting diff.

On each revision the watcher can review during CI. By default it defers corrections, replies and thread resolution until checks settle. Let it consolidate findings, comments and failures. Do not start a parallel fix while waiting-for-ci or ci-delayed. A conflict requires inspection. A delayed CI notification does not require resume.

For a blocked PR explain the blocker. Offer continue for one extra round, pause, or takeover. After takeover, update from the exact remote head in an isolated worktree. Respect existing user edits. Return ownership with resume. Never approve a human disagreement or reconcile an ambiguous write without explicit user validation.

For unrelated findings check GitHub and Linear for existing work. Suggest a separate correction and wait for approval unless repository policy explicitly authorizes it. Start from the trunk in a separate worktree, use /pr and link the original issue. Never recursively create follow-ups. Never remove assertions or weaken CI to get a green result.
