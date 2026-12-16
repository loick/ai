---
name: pr-watch
description: Check whether PR Flow is watching a PR, diagnose missed reviews or comments, register a PR, request a correction or explicitly take over.
---

# Coordinate through the watcher

When asked whether a PR is being watched, run `pr-flow status --json` on the watcher host. Match the exact owner/repo#number in prs. Report watcher PID or offline, last successful GitHub read (updated), PR status, block, reviewedCurrent, active agents, pendingComments and pendingAuthors. Use `pr-flow show OWNER/REPO#N` for details. An archived record alone does not establish active tracking. If the host differs or fields are unavailable, say what remains unverified.

Read `pr-flow activity OWNER/REPO#N` for the event history. Separate observed comments, accepted changes, answers, rejections, published replies and resolved threads. Check decisions in show for the exact response. Never present an intended reply as already published. A missing or incomplete comment response means the correction model failed validation. Explain that the user can retry with `pr-flow resume OWNER/REPO#N` and mention any auto-merge setting. It does not require the user to reply on GitHub.

Distinguish polling from processing. A blocked or paused PR may keep refreshing GitHub while skipping reviews and corrections. A running PID alone does not prove a recent read. Zero correction rounds or an empty agent queue does not prove review was skipped. For a specific reviewer, check unseen snapshot events against seen IDs. Report any blocker and the appropriate next step. For a status question never run tick, watch, resume or another writer.

Use `pr-flow watch NUMBER --intent TEXT` in the source checkout. Add an origin session or initiative if available. Default watch can modify the PR and reply publicly. Use only for authorized follow-up. For observation alone use status.

Use `pr-flow show OWNER/REPO#N` before intervening. Send user instructions through `pr-flow request OWNER/REPO#N TEXT`. Never launch a competing writer. For stacks, inspect dependencies, handle parents first and only use restack with approval for the specific rewrite. Check each resulting diff.

On each revision the watcher can review during CI. By default it defers corrections, replies and thread resolution until checks settle. Let it consolidate findings, comments and failures. Do not start a parallel fix while waiting-for-ci or ci-delayed. A conflict requires inspection. A delayed CI notification does not require resume.

For a blocked PR explain the blocker. Offer continue for one extra round, pause, or takeover. After takeover, update from the exact remote head in an isolated worktree. Respect existing user edits. Return ownership with resume. Never approve a human disagreement or reconcile an ambiguous write without explicit user validation.

For unrelated findings check GitHub and Linear for existing work. Suggest a separate correction and wait for approval unless repository policy explicitly authorizes it. Start from the trunk in a separate worktree, use /pr and link the original issue. Never recursively create follow-ups. Never remove assertions or weaken CI to get a green result.
