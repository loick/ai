# RTK

Native hooks rewrite supported shell commands before execution in Claude Code and Codex. Keep using normal commands; unsupported commands run unchanged. The clients retain their normal approval and execution checks.

- `rtk proxy <command>`: obtain unfiltered output when investigating a failure or checking complete results.
- `rtk gain`: inspect measured savings; do not infer savings from the setup alone.
- `rtk --help`: current command reference.

## Setup and verification

Run this repo's `install.sh` to reconcile both clients without letting an initializer rewrite the shared instructions through their symlinks. RTK must already be installed and provide `rtk hook claude` and `rtk hook codex`.

Use `rtk init --show` and `rtk init --codex --show` to inspect registration. Restart the clients after installation; in Codex, review/trust the new RTK hook in `/hooks`. Verify a supported command is rewritten once. Codex does not need to expand this file's `@` reference for its native hook to work.
