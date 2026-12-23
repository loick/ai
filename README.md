# ai

My approach to building with and adopting AI, and the portable config that implements it.

Two things live here:

- **The playbook** (`ai-manifesto/`): an opinionated, team-facing take on doing AI well.
- **The config** (everything else): a portable AI coding-agent setup, shared across machines and tools.

## The playbook

> **You own the whole loop.** Specify, orchestrate, verify, then find out what changed.

- **[Manifesto](./ai-manifesto/MANIFESTO.md)**: 10 principles. Where your effort should go, how to review, how to coordinate, how to keep data and judgment where they belong.
- **[Playbook](./ai-manifesto/PLAYBOOK.md)**: the tunable dials. Parallelism, layered review and AI-merge gates, the hard floor, PR ownership, tickets, project forecasting, security & confidentiality, model selection.
- **[WAT](./ai-manifesto/WAT.md)**: the Workflows / Agents / Tools architecture that makes the manifesto buildable. Probabilistic AI reasons, deterministic code executes.

A mindset, not a rulebook. The principles are stable; the numbers and mechanics change as models and tooling improve. For engineers and non-engineers alike.

## The setup

The [PR Flow toolkit](./tools/pr-flow/README.md) includes six skills, a terminal board and an on-demand watcher. Use `/pr` for reviewed publication or to draft the description alone. The watcher requires Node 22+, Git and an authenticated GitHub CLI. Installation alone does not start it.

Portable AI coding-agent config, shared across machines and tools. `install.sh` links `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` to the same `AGENTS.md`, and exposes the shared `RTK.md` guide to both clients. Custom skills are linked into `~/.claude/skills` for Claude Code and `~/.agents/skills` for Codex. Remote skills are installed for Claude Code, Codex, and Cursor. Plugins and MCP servers are configured for both clients. Slash commands are configured for Claude Code. Both clients default to automatic approval review: `auto` mode in Claude Code, `auto_review` with the `workspace-write` sandbox in Codex.

### Prerequisites

The toolchain is **not** installed by this repo. Ensure these are present first (they come from a normal dev machine setup, e.g. Homebrew):

```sh
brew install jq node
brew install --cask claude-code
```

RTK must also be installed and support `rtk hook claude` and `rtk hook codex` (verified with RTK 1.1.0). The installer registers these native hooks, preserving other hooks and settings. Codex uses `$CODEX_HOME` when set, otherwise `~/.codex`.

Optional, for React Native / Expo debugging on simulators and emulators: `npx @swmansion/argent@latest init` installs the `argent` CLI, which `setup-mcp.sh` wires up as an MCP server (skipped automatically if the CLI isn't present).

### Install

```sh
cp .env.example .env   # fill in your tokens
./install.sh
```

Re-run `./install.sh` to reconcile the managed configuration. Native RTK hook declarations are deduplicated on each run. Restart Claude Code and Codex afterward so new sessions load the hooks and shared instructions. Use this installer for RTK setup: running `rtk init` directly can rewrite the shared documents through their symlinks.

Each run also removes skills, commands, plugins and MCP servers that an earlier run installed and this repo no longer lists. Anything the installer did not add stays in place. Run `./install.sh --dry-run` to preview the removals. Installed items are recorded in `~/.local/state/ai/installed.json`; removed files go to the Trash, or to `~/.local/state/ai/removed` without one.

Check registration with `rtk init --show` and `rtk init --codex --show`. In Codex, open `/hooks` and review/trust the new RTK hook before testing: newly added or changed non-managed hooks are skipped until trusted. Verify a supported command is rewritten once in each client. Run `node --test setup-rtk.test.mjs prune.test.mjs` for the configuration merge and removal checks.

After downloading remote skills, the installer applies `patches/grilling.patch` to ask one question at a time. Upstream remains the source; if the patch no longer applies, installation fails so the customization can be reviewed.

### UX Council

`./install.sh` installs the UX Council skill and registers Lazyweb and Duo Gallery in Claude Code and in Codex when its CLI is available. Lazyweb uses an install token saved in `~/.lazyweb/lazyweb_mcp_token`; no sign-in needed. Duo Gallery is free and requires no account. [Lazyweb MCP](https://design.lazyweb.com/mcp) · [Duo Gallery MCP](https://duogallery.io/mcp-server)

Invoke `$ux-council` in Codex or `/ux-council` in Claude Code. The skill uses Lazyweb for reports on existing screens and Duo Gallery to find complementary iOS references by category or interface pattern. It returns the report link when available and ends with one change to prototype.

### Interactive PR feedback

Use `/pr-feedback <GitHub PR URL>` to watch a PR until it merges and decide on feedback one item at a time: accept, correct and resolve; or reject with a previewed reply and resolve. Equivalent decisions are reused within that PR. Replies carry no model attribution. Progress lives outside the repo under `~/.local/state/ai/pr-feedback/`; a live agent session is required to keep listening.

### Layout

- `AGENTS.md`: global agent instructions (`CLAUDE.md` is a symlink)
- `RTK.md`: rule file `@`-imported by `AGENTS.md`
- `skills/`: custom skills; `skills.txt`: remote skills to install
- `commands/`: global slash commands
- `plugins.txt`: Claude Code and Codex plugins and their marketplaces
- `prune.mjs`: removes items retired from this repo
- `setup-mcp.sh`: MCP server and permission configuration

### Secrets

`.env` is gitignored and never committed. See `.env.example` for what each var is for.
