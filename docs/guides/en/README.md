# Documentation

[Home](../../../README.md) · [简体中文](../zh-CN/README.md)

To run the gateway, follow the [quick start](../../../README.md#quick-start).

| Guide | Contents |
| --- | --- |
| [Installation and Startup](getting-started.md) | Runtime requirements, Bun (recommended), npx, provider setup, and running from source |
| [Claude Code](claude-code.md) | settings.json, gateway model discovery, and model mappings |
| [OpenCode](opencode.md) | v2 Responses plugin, automatic model discovery, and v1 Anthropic SDK setup |
| [Codex](codex.md) | config.toml, `GITHUB_COPILOT_API_KEY` setup, model catalog, and auto-review mapping |
| [AGY CLI](agy-cli.md) | Gemini gateway setup, cross-platform settings, and [AGY CLI Statusline](agy-cli.md#agy-cli-statusline) |
| [DeepSeek Harness](dsh.md) | Install `dsh-copilot-api` and connect it to the local gateway |
| [Docker](docker.md) | Docker Compose, persistent storage, and networking |
| [Multi-instance deployment](multi-instance.md) | Run multiple gateways with the `-native-cluster` Docker image, shared PostgreSQL and Redis, and NGINX affinity |
| [Desktop App](desktop.md) | Installation, accounts, and advanced settings |
| [Plugins and Tool Search](integrations.md) | Claude Code / OpenCode plugins and the MCP tool search bridge |
| [Agent Skills](integrations.md#install-agent-skills) | User-level web search, image, and video skills |
| [Gateway event plugins](gateway-plugins.md) | Observe request state, timing, and usage with server-side plugins |
| [Usage Monitoring](usage.md) | Usage dashboard, token history, and quota monitoring |
| [CLI Reference](cli.md) | Commands, options, and request examples |
| [Configuration Reference](configuration.md) | config.json options, model routing, and transport settings |
| [API and Authentication](api.md) | Endpoints, API keys, and admin authentication |
| [Troubleshooting](troubleshooting.md) | Fixes for Claude models missing from the Copilot model list |
