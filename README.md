# ai

My approach to building with and adopting AI, and the portable config that implements it.

Two things live here:

- **The playbook** (`ai-manifesto/`): an opinionated, team-facing take on doing AI well.
- **The config** (everything else): a portable AI coding-agent setup, shared across machines and tools.

## The playbook

> **The spine:** your job is the whole loop, specify, orchestrate, verify. The agent only takes the middle. Both ends stay yours.

- **[Manifesto](./ai-manifesto/MANIFESTO.md)**: 14 principles. Where your effort should go, how to review, how to coordinate, how to keep data and judgment where they belong.
- **[Playbook](./ai-manifesto/PLAYBOOK.md)**: the tunable dials. Parallelism, layered review and AI-merge gates, the hard floor, PR ownership, tickets, project forecasting, security & confidentiality, model selection.
- **[WAT](./ai-manifesto/WAT.md)**: the Workflows / Agents / Tools architecture that makes the manifesto buildable. Probabilistic AI reasons, deterministic code executes.

A mindset, not a rulebook. The principles are stable; the numbers and mechanics change as models and tooling improve. For engineers and non-engineers alike.

## The setup

The [PR Flow toolkit](./tools/pr-flow/README.md) includes six skills, a terminal board and an on-demand watcher. Use `/pr` for reviewed publication or to draft the description alone. The watcher requires Node 22+, Git and an authenticated GitHub CLI. Installation alone does not start it.

Portable AI coding-agent config, shared across machines and tools. `install.sh` links `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` to the same `AGENTS.md`, and exposes the shared `RTK.md` guide to both clients. Custom skills are linked into `~/.claude/skills` for Claude Code and `~/.agents/skills` for Codex. Remote skills are installed for Claude Code, Codex, and Cursor. Subagents, slash commands, output styles and MCP setup are configured for Claude Code.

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

Check registration with `rtk init --show` and `rtk init --codex --show`. In Codex, open `/hooks` and review/trust the new RTK hook before testing: newly added or changed non-managed hooks are skipped until trusted. Verify a supported command is rewritten once in each client. Run `node --test setup-rtk.test.mjs` for the configuration merge checks.

After downloading remote skills, the installer applies `patches/grilling.patch` to ask one question at a time. Upstream remains the source; if the patch no longer applies, installation fails so the customization can be reviewed.

### UX Council

`./install.sh` installs the UX Council skill and registers Lazyweb and Duo Gallery in Claude Code and in Codex when its CLI is available. Sign in to Lazyweb on first use. Duo Gallery is free and requires no account. [Lazyweb MCP](https://design.lazyweb.com/mcp) · [Duo Gallery MCP](https://duogallery.io/mcp-server)

Invoke `$ux-council` in Codex or `/ux-council` in Claude Code. The skill uses Lazyweb for reports on existing screens and Duo Gallery to find complementary iOS references by category or interface pattern. It returns the report link when available and ends with one change to prototype.

### Interactive PR feedback

Use `/pr-feedback <GitHub PR URL>` to watch a PR until it merges and decide on feedback one item at a time: accept, correct and resolve; or reject with a previewed reply and resolve. Equivalent decisions are reused within that PR. Replies carry no model attribution. Progress lives outside the repo under `~/.local/state/ai/pr-feedback/`; a live agent session is required to keep listening.

### Install as a plugin (shareable skills only)

The shareable parts — skills, slash commands, and the output style — are also packaged as a Claude Code plugin, so others can use them without cloning. **In Claude Code** (these are prompt commands, not shell), run:

```text
/plugin marketplace add loick/ai
/plugin install ai-config@loick-ai
/reload-plugins
```

The skills load namespaced under `ai-config:` (e.g. `/ai-config:comment-audit`, `/ai-config:xp-reviewer`), and the output style becomes selectable. Publicly installable while the repo is public.

It intentionally does **not** carry the global agent instructions, subagent catalog, or MCP setup — a plugin can't ship those; run `install.sh` for the full setup.

### Layout

- `AGENTS.md`: global agent instructions (`CLAUDE.md` is a symlink)
- `RTK.md`: rule file `@`-imported by `AGENTS.md`
- `.claude-plugin/`: plugin + marketplace manifests, so the shareable skills/commands/output-style install via `/plugin`
- `agents.txt`: subagents to pull from the upstream catalog
- `skills/`: custom skills; `skills.txt`: remote skills to install
- `commands/`: global slash commands
- `output-styles/`: Claude Code output styles
- `plugins.txt`: Claude Code plugins and their marketplaces
- `setup-mcp.sh`: MCP server and permission configuration

### Secrets

`.env`, `gmail-oauth.keys.json`, and `gmail-oauth.credentials.json` are gitignored and never committed. See `.env.example` for what each var is for.
