---
name: pr-board
description: Show a live terminal dashboard or a linked snapshot of all watched GitHub PRs, agents, CI and blockers.
---

# PR board

Always label a chat response as a static snapshot with its timestamp and give the command `pr-flow board` for live updates in another interactive terminal on the same host. For a chat snapshot run `pr-flow status --json` once. Show Planned, Development and Tracked PRs separately. Report each batch's published count over its total. Show local IDs, titles, branches, last activity and stale markers before publication. Link every published PR. Group tracked PRs by action needed, ready, in progress and waiting. Show waiting-for-origin as queued for the original session and with-origin as claimed. A claim alone cannot confirm live activity. Never infer that a stale agent is still running. Use `pr-flow drop ID` only when asked to remove an unpublished item. Show CI, active agent roles, queued work, parent stack, last successful refresh and any stale or offline state. Prefer concrete next actions. Inspect a single PR with `pr-flow show OWNER/REPO#N`. Keep private details in the originating environment.

For a live view run `pr-flow board` in a persistent interactive terminal if available. If only captured output is supported, show a snapshot and provide the live terminal command. Do not loop model calls or claim that old chat messages refresh. The board does not start a watcher.

Use 🟣 Waiting for CI, 🔵 In merge queue and 🟢 Merged in chat snapshots. Show the last detected merge separately for five minutes and exclude it from active counts.
