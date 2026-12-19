#!/bin/sh

SETTINGS="$HOME/.claude/settings.json"
MCP_FILE="$HOME/.claude.json"

# Ensure files exist with valid JSON
if [ ! -f "$SETTINGS" ]; then
  echo "{}" > "$SETTINGS"
fi
if [ ! -f "$MCP_FILE" ]; then
  echo "{}" > "$MCP_FILE"
fi

# Upsert an MCP server config. Always overwrites so the script stays the source
# of truth — re-running install.sh reconciles any config drift in ~/.claude.json.
# Usage: add_mcp <name> <json-object>
add_mcp() {
  name="$1"
  config="$2"

  tmp=$(mktemp)
  jq --arg name "$name" --argjson config "$config" \
    '.mcpServers[$name] = $config' "$MCP_FILE" > "$tmp" && mv "$tmp" "$MCP_FILE"
  echo "  ✔ MCP '$name' configured"
}

# Add a permission if it doesn't already exist.
# Usage: add_permission <tool>
add_permission() {
  tool="$1"

  existing=$(jq -r --arg tool "$tool" '.permissions.allow // [] | index($tool)' "$SETTINGS")
  if [ "$existing" != "null" ]; then
    echo "  ↳ Permission '$tool' already set, skipping"
    return
  fi

  tmp=$(mktemp)
  jq --arg tool "$tool" \
    '.permissions.allow = ((.permissions.allow // []) + [$tool])' "$SETTINGS" > "$tmp" && mv "$tmp" "$SETTINGS"
  echo "  ✔ Permission '$tool' added"
}

echo "Configuring Claude MCP servers..."

add_mcp "context7" '{
  "command": "npx",
  "args": ["-y", "@upstash/context7-mcp@latest"]
}'

add_permission "mcp__context7__resolve-library-id"
add_permission "mcp__context7__query-docs"

add_mcp "chrome-devtools" '{
  "command": "npx",
  "args": ["-y", "chrome-devtools-mcp@latest"]
}'

# Lazyweb's OAuth only accepts hosted Claude connectors: local clients send its
# install token as a Bearer header. The token is minted once and kept out of Git.
LAZYWEB_TOKEN_FILE="$HOME/.lazyweb/lazyweb_mcp_token"
if [ ! -s "$LAZYWEB_TOKEN_FILE" ]; then
  mkdir -p "$(dirname "$LAZYWEB_TOKEN_FILE")"
  # jq rejects an escape in this response, so node parses it.
  (umask 077; curl -fsS -X POST https://www.lazyweb.com/api/mcp/install-token \
    -H "content-type: application/json" \
    -d "{\"install_channel\":\"curl\",\"install_id\":\"$(uuidgen | tr '[:upper:]' '[:lower:]')\"}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).token||""))' \
    > "$LAZYWEB_TOKEN_FILE") || rm -f "$LAZYWEB_TOKEN_FILE"
fi
LAZYWEB_TOKEN=$(tr -d '[:space:]' < "$LAZYWEB_TOKEN_FILE" 2>/dev/null)

if [ -n "$LAZYWEB_TOKEN" ]; then
  add_mcp "lazyweb" "$(jq -n --arg auth "Bearer $LAZYWEB_TOKEN" '{
    type: "http",
    url: "https://www.lazyweb.com/mcp",
    headers: { Authorization: $auth }
  }')"
else
  echo "  ✘ Lazyweb token unavailable: MCP 'lazyweb' not configured"
fi

add_mcp "duo-gallery" '{
  "type": "http",
  "url": "https://duogallery.io/mcp"
}'

if command -v codex > /dev/null 2>&1; then
  if [ -n "$LAZYWEB_TOKEN" ]; then
    # codex mcp add cannot set headers: rewrite the table so the token stays current.
    codex mcp logout lazyweb > /dev/null 2>&1 || true
    codex mcp remove lazyweb > /dev/null 2>&1 || true
    printf '\n[mcp_servers.lazyweb]\nurl = "https://www.lazyweb.com/mcp"\nhttp_headers = { Authorization = "Bearer %s" }\n' \
      "$LAZYWEB_TOKEN" >> "${CODEX_HOME:-$HOME/.codex}/config.toml"
  fi
  if ! codex mcp get duo-gallery > /dev/null 2>&1; then
    codex mcp add duo-gallery --url https://duogallery.io/mcp
  fi
fi

# Device-control MCP for debugging React Native / Expo apps on iOS
# simulators, Android emulators, and Chromium. The MCP server ships with the
# argent CLI, so install it globally when it isn't already on PATH.
if ! command -v argent > /dev/null 2>&1; then
  echo "  … argent CLI not found — installing @swmansion/argent globally"
  npm install -g @swmansion/argent@latest > /dev/null 2>&1 || true
fi
if command -v argent > /dev/null 2>&1; then
  add_mcp "argent" '{
    "type": "stdio",
    "command": "argent",
    "args": ["mcp"]
  }'
else
  echo "  ⚠ argent CLI unavailable (npm install failed?) — skipping argent MCP"
fi

if [ -z "$NOTION_API_TOKEN" ]; then
  echo "  ⚠ NOTION_API_TOKEN not set, skipping Notion MCP"
else
  add_mcp "notion" "{
    \"command\": \"notion-mcp-server\",
    \"env\": { \"NOTION_TOKEN\": \"$NOTION_API_TOKEN\" }
  }"
fi
