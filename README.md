# Copilot API

Use **Claude Code, Codex, OpenCode and Antigravity CLI** with the AI subscriptions and API keys you already have. Copilot API runs locally and connects your coding tools to multiple model providers through one address.

[Send your first request and verify which model served it](https://caozhiyuan.github.io/copilot-api/guides/codex-copilot/). The guide uses Codex + GitHub Copilot as an example; the same setup and verification workflow applies to other configured providers, including DeepSeek and OpenCode Go API keys.

<p align="center">
  <a href="#cli">Run with npx / bunx</a> &middot;
  <a href="https://github.com/caozhiyuan/copilot-api/releases">Download the desktop app</a> &middot;
  <a href="docs/guides/en/docker.md#using-with-docker">Docker</a> &middot;
  <a href="https://caozhiyuan.github.io/copilot-api/">Website</a> &middot;
  <a href="#desktop-app">Watch the demo</a> &middot;
  <a href="#copilot-remote">Copilot Remote</a> &middot;
  <a href="docs/guides/en/README.md">Docs</a> &middot;
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jeffreycao/copilot-api"><img src="https://img.shields.io/npm/v/@jeffreycao/copilot-api.svg" alt="npm version"></a>
  <a href="https://github.com/caozhiyuan/copilot-api/blob/dev/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
  <a href="https://github.com/caozhiyuan/copilot-api/stargazers"><img src="https://img.shields.io/github/stars/caozhiyuan/copilot-api.svg" alt="GitHub stars"></a>
  <a href="https://x.com/JeffreyCao0"><img src="https://img.shields.io/badge/X-@JeffreyCao0-000000?logo=x&logoColor=white" alt="Follow @JeffreyCao0 on X"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-%3E%3D1.4.4-orange.svg" alt="Bun >= 1.4.4"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node-22%20%7C%2024%20%7C%2026-green.svg" alt="Node.js 22, 24, or 26"></a>
</p>

<p align="center">
  <img src="docs/hero/copilot-api-hero.svg" alt="Coding agents connect through Copilot API to your model providers" width="1600" />
</p>

## Quick Start

### CLI

Use `npx` with Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` or `bunx` with Bun 1.4.4 or later.

```sh
npx @jeffreycao/copilot-api@latest start
```

Alternatively, run with Bun >= 1.4.4, which can offer better performance:

```sh
bunx --bun @jeffreycao/copilot-api start
```

Use `--bun` to select the Bun runtime and omit `@latest` for routine starts to reuse the cache. See [Bun setup](docs/guides/en/getting-started.md#using-with-bun) for global installation and upgrades.

On first launch, follow the provider setup prompt if no provider is configured. Once the gateway is running, open the [Web Console](http://localhost:4141/console) to manage client keys and providers, then generate your coding agent’s configuration under **Client integrations**.

### Desktop

1. [Download the desktop app](docs/guides/en/desktop.md#electron-desktop-app). It includes Node.js.
2. If you want separate usage tracking or spending limits, create a **Client API Key**. To connect a model provider, sign in or enter the provider’s API key, then start the gateway.
3. In **Client integrations**, choose your coding agent and model, then apply the settings. If you created a client key, use that key for the agent, not the provider’s API key.
4. Restart the agent and send a message. Open **Token Usage** to find your request.

### Docker

Follow the [Docker guide](docs/guides/en/docker.md#using-with-docker) to start the gateway with Docker Compose.

## Copilot Remote

Control Codex running on your own computer from a phone or desktop browser over private HTTPS, using your existing Codex configuration (including API keys and custom providers). Copilot Remote currently supports Codex only and does not require a ChatGPT account. ChatGPT users can also use the official Codex remote control solution when available and permitted by their organization.

Start or resume conversations, switch models and reasoning effort, use skills and Plan mode, and follow live tool activity and streaming responses. Run up to four independent tasks at once, with explicit project registration and approval controls.

Copilot Remote is a separate package (`@jeffreycao/copilot-remote`) that runs on Bun 1.5.0+. Keep the host on a trusted private network, such as Tailscale or an IT-authorized corporate VPN.

[Setup and security guide](packages/remote/README.md) · [Watch the mobile demo (41 seconds)](docs/videos/copilot-remote-mobile-en.mp4)

## Highlights

- **Unified API Gateway** serving OpenAI-compatible Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic-compatible Messages (`/v1/messages`), and Gemini REST (under `/v1beta/models`) from one local address.
- **Multi-Provider**: Route GitHub Copilot, the built-in `codex` and `xai` providers, and third-party providers (Kimi, DeepSeek, DashScope, OpenRouter, OpenCode Go, Google Gemini, or a custom provider from models.dev) behind the same gateway. GitHub Copilot is optional — with at least one enabled provider, the server starts in provider-only mode without a GitHub token.
- **Coding Agent Ready** with one-click desktop setup and guides for Claude Code, OpenCode, Codex, Antigravity CLI, and DeepSeek Harness, including model discovery, merged model catalogs, and installable web-search / image / video [Agent Skills](docs/guides/en/integrations.md#install-agent-skills).
- **Model mappings**: Give compatible upstream models one alias and configure failover or session-balanced routing without changing the model name in your client.
- **Request Trace & usage**: Inspect a traced request’s actual model, retries and time to first token. Track spending per client key or export the filtered token usage summary as a shareable PNG.
- **Streaming & WebSocket**: SSE streaming for all four client-facing protocols, with WebSocket used upstream automatically where supported.

## Desktop App and Web Console

Both interfaces let you configure providers, choose which models clients can see, check subscription quotas and token usage, set USD spending limits per API key, edit settings, and stream logs.

### Desktop App

[Download the desktop app](https://github.com/caozhiyuan/copilot-api/releases) for Windows x64 (`.exe`), macOS Apple Silicon (`.dmg`), or Linux x64 (`.AppImage`). Sign in or enter a provider API key to start the local gateway, connect coding agents in one click, and generate images and videos. See the [desktop setup guide](docs/guides/en/desktop.md#electron-desktop-app).

https://github.com/user-attachments/assets/f8698a67-6a53-4446-934d-cd5748daf0b6

<details>
<summary>Screenshots (Dashboard, Client Integrations, Token Usage, API Keys)</summary>

<p align="center">
  <img src="docs/screenshots/desktop-dashboard.png" alt="Copilot API desktop app dashboard" width="49%" />
  <img src="docs/screenshots/desktop-client-integrations.png" alt="Copilot API one-click coding client integrations" width="49%" />
</p>
<p align="center">
  <img src="docs/screenshots/desktop-token-usage.png" alt="Copilot API desktop app token usage view" width="49%" />
  <img src="docs/screenshots/desktop-api-keys.png" alt="Copilot API gateway API keys and USD spending limits" width="49%" />
</p>

</details>

### Web Console

On the gateway machine, open <http://localhost:4141/console> and sign in with `auth.adminApiKey` from `config.json` (`/data/config.json` in Docker). Choose **View usage only**, or open the [Client Portal](http://localhost:4141/console/usage) directly with a regular API key if required. It provides read-only usage, available models, subscriptions, and client setup. Desktop users can open the Web Console next to the service addresses on the dashboard while the server is running.

- **Remote access** — Use an HTTPS reverse proxy such as `https://gateway.example.com/console`. Remote HTTP sends the Admin Key in plaintext.
- **Coding agent setup** — Copy or download configs and terminal commands for Codex, Claude Code, OpenCode, DeepSeek Harness, and AGY CLI. To use Agent Skills, run the generated environment commands before launching Codex or Claude Code.
- **Running from source** — Use `bun run start:web` to build the console and start the gateway. npm packages and Docker images already include the console.

## Compatibility

Every client talks to the same local endpoint. The gateway routes each request to GitHub Copilot, the built-in `codex` or `xai` provider, or a configured third-party provider, translating between protocols when the provider speaks a different one.

**Client / Protocol Matrix** (documented setups)

| Client | Chat Completions | Responses | Anthropic Messages | Gemini REST | Recommended |
|---|:---:|:---:|:---:|:---:|---|
| Claude Code | — | — | ✅ Native / Adapter | — | Anthropic Messages |
| OpenCode | ✅ Native | ✅ Native / Adapter | ✅ Native / Adapter | — | v2: Responses; v1: Messages |
| Codex | — | ✅ Native / Adapter | — | — | Responses |
| [Antigravity CLI (agy)](docs/guides/en/agy-cli.md#connect-to-copilot-api) | — | — | — | ✅ Native / Adapter | Gemini REST |
| DeepSeek Harness | — | ✅ Native / Adapter | ✅ Native / Adapter | — | Responses |
| OpenAI-compatible clients | ✅ Native | ✅ Native / Adapter | — | — | Chat Completions |
| Anthropic-compatible clients | — | — | ✅ Native / Adapter | — | Anthropic Messages |

**Providers and protocols.** Protocol support is model-specific. Chat Completions requires a native endpoint. Responses, Messages, and Gemini REST can use supported adapters. The built-in `codex` provider uses Responses natively. Third-party providers can use `anthropic`, `openai-compatible`, `openai-responses`, or `google` (native Gemini REST), with per-model overrides.

## Documentation

| Guide | Contents |
| --- | --- |
| [Installation and Startup](docs/guides/en/getting-started.md) | Prerequisites, project overview, `npx` and source runs, running without GitHub Copilot, and gateway API key setup |
| [Claude Code](docs/guides/en/claude-code.md) | settings.json, gateway model discovery, model mappings, auto-compact window, and WebSearch behavior |
| [OpenCode](docs/guides/en/opencode.md) | v2 Responses plugin and automatic model discovery, native compaction, model capabilities and pricing, context limits, and v1 Anthropic SDK setup |
| [Codex](docs/guides/en/codex.md) | A full `config.toml` provider block, `GITHUB_COPILOT_API_KEY` environment variable setup, auto-review model mapping, generating `model_catalog.json`, and the merged model picker catalog with protocol adapters |
| [AGY CLI](docs/guides/en/agy-cli.md) | Gemini gateway setup, cross-platform settings, and [AGY CLI Statusline](docs/guides/en/agy-cli.md#agy-cli-statusline) |
| [DeepSeek Harness](docs/guides/en/dsh.md) | Install `dsh-copilot-api`, save the gateway API key, and choose Responses or Messages |
| [Docker](docs/guides/en/docker.md) | Docker Compose quick start, the `/data` persistent mount and its ownership repair, supported environment variables, and host interface binding |
| [Multi-instance deployment](docs/guides/en/cluster.md) | Run multiple gateways with the `-native-cluster` Docker image, shared PostgreSQL and Redis, and NGINX affinity |
| [Desktop App](docs/guides/en/desktop.md) | Copilot sign-in, Codex OAuth account switching, API-key providers, one-click start / stop, shared model mappings, advanced settings, and per-platform installers |
| [Remote](packages/remote/README.md) | Install the standalone `@jeffreycao/copilot-remote` npm package with Bun, configure HTTPS/TLS and local Codex access, register projects, and control Codex from a trusted browser |
| [Plugins and Tool Search](docs/guides/en/integrations.md) | The Responses `tool_search` MCP bridge (not needed on opencode v2, which already defers tools through Code Mode), Claude Code `agent-inject` and `tool-search` marketplace plugins, and the OpenCode session context plugin |
| [Agent Skills](docs/guides/en/integrations.md#install-agent-skills) | Install web search, image, and video skills in your user directory |
| [Gateway event plugins](docs/guides/en/gateway-plugins.md) | Observe request state, timing, and usage with server-side plugins |
| [Usage Monitoring](docs/guides/en/usage.md) | Read-only Console access and query parameters, period selectors, Copilot quota progress, token and cost metric cards, trend charts, and paginated request events |
| [CLI Reference](docs/guides/en/cli.md) | Command structure, global options, and the full option sets for the `start`, `auth`, and `debug` subcommands with example usage |
| [Configuration Reference](docs/guides/en/configuration.md) | Every `config.json` field: gateway and admin API keys, provider definitions, model mappings, WebSocket and HTTP transport, timeouts, and context management |
| [API and Authentication](docs/guides/en/api.md) | Allowed auth headers and CORS rules, OpenAI, Codex backend, and Anthropic endpoints, usage monitoring routes, and admin configuration endpoints |
| [Troubleshooting](docs/guides/en/troubleshooting.md) | Common issues and solutions |

Before using GitHub Copilot, read the [GitHub Copilot Security Notice](NOTICE.md#github-copilot-security-notice).

## Support

If Copilot API makes your AI coding workflow better, consider giving it a ⭐ on [GitHub](https://github.com/caozhiyuan/copilot-api)!
