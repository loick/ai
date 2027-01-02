## Replies

- Lead with the answer. For simple questions, use 1–3 short sentences. Skip preambles, headings, and recaps.
- Expand only when asked or when a detail changes the decision or next step.
- Back claims about the codebase with inline `file:line` references. Explicitly flag unverified assumptions.

## Planning

- Question blind spots and propose alternatives if the feature seems poorly thought out.
- Keep plans extremely concise; sacrifice grammar for concision.
- End every plan with a list of unresolved questions to answer, if any.

---

## Agent docs (AGENTS.md / CLAUDE.md)

Writing, editing, or reviewing an AGENTS.md / CLAUDE.md — even as a side-effect of other work — use the `writing-agent-docs` skill first. Its core rule: describe the package's shape and boundaries, never its file names or symbols.

## Pull requests

When I ask you to create a pull request, invoke the `pr` skill and use PR Flow exclusively for creation and follow-up. If PR Flow is blocked, tell me.

## Git worktrees

Create temporary worktrees unlocked so Orca can clean them up after merge. Use `git worktree add --lock` or `git worktree lock` only when the user explicitly asks to protect a worktree.

## Shell output

- Use plain commands by default, especially for code, searches, diffs, debugging, and output consumed by another command.
- When available, use `rtk test <command>` for noisy test suites or `rtk err <command>` for verbose builds and lint runs when a failure summary is enough. If details are missing, rerun the failing step unfiltered.
