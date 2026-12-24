#!/bin/sh

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Preview what the next install would remove.
[ "$1" = "--dry-run" ] && exec node "$SCRIPT_DIR/prune.mjs" --dry-run

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Env
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

if [ -f "$SCRIPT_DIR/.env" ]; then
  set -a
  . "$SCRIPT_DIR/.env"
  set +a
  echo "✔ .env loaded"
else
  echo "⚠ No .env file found — copy .env.example to .env and fill in your values"
fi

# jq and node are provided by the machine's package manager, not this repo.
command -v jq > /dev/null 2>&1 || { echo "✘ jq is required; install jq first" >&2; exit 1; }
command -v node > /dev/null 2>&1 || { echo "✘ node is required; install node first" >&2; exit 1; }
RTK_BIN="$(command -v rtk)" || { echo "✘ RTK is required; install rtk first" >&2; exit 1; }
rtk hook claude --help > /dev/null || exit 1
rtk hook codex --help > /dev/null || exit 1

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# AGENTS.md (CLAUDE.md is a symlink to it)
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

CLAUDE_DIR="$HOME/.claude"
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"

mkdir -p "$CLAUDE_DIR" "$CODEX_DIR"
ln -sfn "$SCRIPT_DIR/AGENTS.md" "$CLAUDE_DIR/CLAUDE.md"
ln -sfn "$SCRIPT_DIR/AGENTS.md" "$CODEX_DIR/AGENTS.md"
for destination in "$CLAUDE_DIR" "$CODEX_DIR"; do
  ln -sfn "$SCRIPT_DIR/RTK.md" "$destination/RTK.md"
done
echo "✔ Shared instructions linked for Claude Code and Codex"

node "$SCRIPT_DIR/setup-rtk.mjs" "$CLAUDE_DIR/settings.json" "$CODEX_DIR/hooks.json" "$RTK_BIN" || exit 1
echo "✔ Native RTK hooks configured for Claude Code and Codex"
echo "  ↳ Restart the clients; in Codex, review/trust the RTK hook in /hooks"

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Claude Code bundled ripgrep
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

# Claude Code bundles its own ripgrep binary to scan ~/.claude/skills/,
# etc. for .md files. npm installs it without execute permissions, so Claude silently finds
# nothing. Fix it here so skills/commands always load after a fresh npm install.
RG_BIN="$(npm root -g 2>/dev/null)/@anthropic-ai/claude-code/vendor/ripgrep/arm64-darwin/rg"
if [ -f "$RG_BIN" ] && [ ! -x "$RG_BIN" ]; then
  chmod +x "$RG_BIN"
  echo "✔ Fixed Claude bundled ripgrep permissions"
fi

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Custom Skills
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

SKILLS_SRC="$SCRIPT_DIR/skills"
SKILLS_DST="$HOME/.claude/skills"

mkdir -p "$SKILLS_DST" "$HOME/.agents/skills"

for skill in "$SKILLS_SRC"/*; do
  name="$(basename "$skill")"
  [ "$name" = ".gitkeep" ] && continue
  for destination in "$SKILLS_DST" "$HOME/.agents/skills"; do
    rm -rf "$destination/$name"
    ln -Fs "$skill" "$destination/$name"
  done
done
echo "✔ Custom skills symlinked for Claude Code and Codex"

if command -v npm >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
  "$SCRIPT_DIR/tools/pr-flow/install.sh" --cli-only || echo "⚠ PR Flow CLI unavailable. See tools/pr-flow/README.md"
else
  echo "⚠ PR Flow CLI requires Node 22+ and npm"
fi

# Install CLI symlinks for any skill that ships a <name>.sh script
mkdir -p "$HOME/bin"
for skill in "$SKILLS_DST"/*; do
  name="$(basename "$skill")"
  script="$skill/$name.sh"
  if [ -f "$script" ]; then
    chmod +x "$script"
    ln -sf "$script" "$HOME/bin/$name"
    echo "✔ $name CLI installed to ~/bin/$name"
  fi
done

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Commands (global slash commands)
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

COMMANDS_SRC="$SCRIPT_DIR/commands"
COMMANDS_DST="$HOME/.claude/commands"

if [ -d "$COMMANDS_SRC" ]; then
  mkdir -p "$COMMANDS_DST"
  for cmd in "$COMMANDS_SRC"/*.md; do
    [ -e "$cmd" ] || continue
    name="$(basename "$cmd")"
    ln -Fs "$cmd" "$COMMANDS_DST/$name"
  done
  echo "✔ Global commands symlinked"
fi

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Remote Skills
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

SKILLS_LIST="$SCRIPT_DIR/skills.txt"

if command -v skills > /dev/null 2>&1 || npm install -g skills > /dev/null 2>&1; then
  # Group skills by repo and install in one call per repo. Disable globbing so a
  # `*` skill token (install every skill in the repo) reaches the CLI literally
  # instead of expanding against the working directory.
  set -f
  grep -v '^\s*#' "$SKILLS_LIST" | grep -v '^\s*$' | awk '{repos[$1] = repos[$1] " --skill " $2} END {for (r in repos) print r repos[r]}' | while read -r cmd; do
    repo=$(echo "$cmd" | awk '{print $1}')
    skill_flags=$(echo "$cmd" | cut -d' ' -f2-)
    # -g --copy installs real files at the user level. Without them the CLI writes
    # repo-local symlinks that Claude also loads, registering each skill twice.
    # shellcheck disable=SC2086
    skills add "$repo" $skill_flags -g --copy -a claude-code codex cursor -y < /dev/null || exit 1
  done || exit 1
  set +f
  for destination in "$HOME/.agents/skills" "$HOME/.claude/skills"; do
    patch -t -N -F 0 -p1 -d "$destination" < "$SCRIPT_DIR/patches/grilling.patch" || exit 1
  done
  echo "✔ Remote skills installed and grilling patch applied"
else
  echo "⚠ Could not install skills CLI — skipping remote skills"
fi

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Plugins
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

PLUGINS_LIST="$SCRIPT_DIR/plugins.txt"

if [ -f "$PLUGINS_LIST" ]; then
  # Add each unique marketplace once
  grep -v '^\s*#' "$PLUGINS_LIST" | grep -v '^\s*$' | awk '{print $1}' | sort -u | while read -r source; do
    claude plugin marketplace add "$source" < /dev/null 2>/dev/null || true
    if command -v codex > /dev/null 2>&1; then
      codex plugin marketplace add "$source" < /dev/null || echo "⚠ Codex marketplace not added: $source"
    fi
  done
  # Install each plugin
  grep -v '^\s*#' "$PLUGINS_LIST" | grep -v '^\s*$' | awk '{print $2}' | while read -r plugin; do
    claude plugin install "$plugin" < /dev/null 2>/dev/null || true
    # `install` keeps an existing version. Codex `plugin add` already fetches the latest one.
    claude plugin update "$plugin" < /dev/null || echo "⚠ Claude plugin not updated: $plugin"
    if command -v codex > /dev/null 2>&1; then
      codex plugin add "$plugin" < /dev/null || echo "⚠ Codex plugin not installed: $plugin"
    fi
  done
  # Hide ponytail's cost band above the prompt; `/ponytail band on` brings it back.
  printf off > ~/.claude/.ponytail-band
  # Stop ponytail from saving a cost and token file per task.
  printf '{"ledger":"false"}' | claude plugin configure ponytail@ponytail --values-stdin || echo "⚠ ponytail ledger not disabled"
  echo "✔ Plugins installed"
fi

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Settings
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

SETTINGS_FILE="$HOME/.claude/settings.json"
DEFAULT_PERMISSION_MODE="auto"

if [ ! -f "$SETTINGS_FILE" ]; then
  printf '{"permissions":{"allow":["Read"],"defaultMode":"%s"}}\n' "$DEFAULT_PERMISSION_MODE" > "$SETTINGS_FILE"
else
  if command -v jq > /dev/null 2>&1; then
    tmp=$(mktemp)
    jq --arg mode "$DEFAULT_PERMISSION_MODE" '
      (if (.permissions.allow | index("Read")) == null then .permissions.allow += ["Read"] else . end)
      | .permissions.defaultMode = $mode
      | if .outputStyle == "Zero Trust Didactic" then del(.outputStyle) else . end
    ' "$SETTINGS_FILE" > "$tmp" && mv "$tmp" "$SETTINGS_FILE"
  else
    echo "⚠ jq not found — skipping settings.json merge (install jq to enable)"
  fi
fi
# Remove only the legacy link created by this checkout.
legacy_style="$HOME/.claude/output-styles/zero-trust-didactic.md"
if [ "$(readlink "$legacy_style" 2>/dev/null)" = "$SCRIPT_DIR/output-styles/zero-trust-didactic.md" ]; then
  unlink "$legacy_style"
fi
echo "✔ Claude settings configured"

# Codex counterpart of Claude's auto mode. These keys must precede the first TOML table.
CODEX_CONFIG="$CODEX_DIR/config.toml"
touch "$CODEX_CONFIG"
tmp=$(mktemp)
{
  printf '%s\n' 'approval_policy = "on-request"' 'approvals_reviewer = "auto_review"' 'sandbox_mode = "workspace-write"'
  awk '/^[[:space:]]*\[/ { table = 1 } table || !/^[[:space:]]*(approval_policy|approvals_reviewer|sandbox_mode)[[:space:]]*=/' "$CODEX_CONFIG"
} > "$tmp" && cat "$tmp" > "$CODEX_CONFIG" || { rm -f "$tmp"; exit 1; }
rm -f "$tmp"
echo "✔ Codex automatic approval review configured"

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# MCP Servers
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

sh "$SCRIPT_DIR/setup-mcp.sh"

# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #
# Retired items
# # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # # #

node "$SCRIPT_DIR/prune.mjs" || exit 1
