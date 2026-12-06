---
name: install-statusline
description: Configure or refresh the Copilot API Statusline in Antigravity CLI.
---

From the root of the `copilot-api-statusline` plugin, prefer running `bun ./scripts/install.js` if `bun` is available (faster startup), otherwise fall back to `node ./scripts/install.js`. Find the plugin's `path` in `agy plugin list --json`, or use the directory two levels above this skill's directory.

Add `--force` only if the user asks to replace a custom statusline or enable one they disabled. Report the installer's result. After `configured` or `unchanged`, tell the user to restart AGY to load the saved command.
