---
name: pr-config
description: Initialize or change personal pr-flow configuration, providers, reviewer profiles and organization or repository overrides outside target repositories.
---

# Configure personal review policy

First run `pr-flow help`. For initial setup use `pr-flow init` in a terminal the user can interact with directly. If the host captures output, give the terminal command or walk through the choices in chat one question at a time. Never run bare init in a captured shell expecting prompts. Wait for confirmation before writing. Offer local history by default, disabled history or a private Git clone. Offer to create a private repository only with explicit authorization. Explain that Git storage automatically exports PR context, observed discussions, decisions and metrics to the private clone when the watcher runs. Never store tokens in YAML.

Run `pr-flow config show --effective` from the target repository. Use `pr-flow config set KEY VALUE` for global preferences. For a repository with Linear MCP use `pr-flow config set linear.mcp true --repo owner/repo` with linear.enabled false and the correct linear.team key. For overrides use the user's pr-flow config directory under XDG_CONFIG_HOME or ~/.config. Use organizations/owner.yaml or repositories/github.com/owner/repo.yaml in lowercase. A profile refers to profiles/name.yaml. Preserve unrelated settings.

Custom reviewers live in reviewers/name.md with YAML frontmatter containing capability and optional triggers.paths globs. Register the name under review.reviewers with always, adaptive or disabled. Verify the effective configuration with `pr-flow config validate --repo owner/repo` and preview activation with review --plan. Never grant a new paid provider, publish configuration or enable automatic merge without authorization.

Use the installed CLI's help for available commands. For installation from the ai checkout run tools/pr-flow/install.sh. The repository's tools/pr-flow/README.md describes the configuration and the limits of each provider.
