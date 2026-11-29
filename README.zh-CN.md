# Copilot API

<p align="center">
  <img src="docs/hero/copilot-api-hero.svg" alt="Copilot API - Universal AI Gateway" width="1600" />
</p>

<p align="center">
  <strong>Universal AI Gateway</strong><br />
  One Gateway. Any Client. Multiple AI Providers.<br />
  Chat Completions &middot; OpenAI Responses &middot; Anthropic Messages &middot; Gemini REST
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jeffreycao/copilot-api"><img src="https://img.shields.io/npm/v/@jeffreycao/copilot-api.svg" alt="npm version"></a>
  <a href="https://github.com/caozhiyuan/copilot-api/blob/dev/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
  <a href="https://github.com/caozhiyuan/copilot-api/stargazers"><img src="https://img.shields.io/github/stars/caozhiyuan/copilot-api.svg" alt="GitHub stars"></a>
  <a href="https://x.com/JeffreyCao0"><img src="https://img.shields.io/badge/X-@JeffreyCao0-000000?logo=x&logoColor=white" alt="在 X 上关注 @JeffreyCao0"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-%3E%3D1.4.4-orange.svg" alt="Bun >= 1.4.4"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node-22%20%7C%2024%20%7C%2026-green.svg" alt="Node.js 22、24 或 26，需安装安全更新"></a>
</p>

<p align="center">
  <a href="README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/caozhiyuan/copilot-api/releases/latest"><strong>下载桌面应用</strong></a> &middot; <a href="https://caozhiyuan.github.io/copilot-api/">项目文档</a>
</p>

Copilot API 是一个本地 AI 网关。你可以把 Claude Code、OpenCode、Codex、Antigravity CLI（`agy`）等客户端连接到它，再通过同一个地址使用 GitHub Copilot、Codex、xAI 或其他模型服务。

<a id="highlights"></a>

## 功能亮点

- **一个地址，四种接口**，支持 OpenAI 兼容的 Chat Completions（`/v1/chat/completions`）、OpenAI Responses（`/v1/responses`）、Anthropic 兼容的 Messages（`/v1/messages`）和 Gemini REST（`/v1beta/models` 下的接口）。
- **支持多家模型服务**：可使用 GitHub Copilot、内置 Codex 和 xAI，也可接入 Kimi、DeepSeek、阿里云百炼（DashScope）、OpenRouter、OpenCode Go、Google Gemini 等服务。先登录账号或填写 API Key，再启动网关。不使用 GitHub Copilot 也可以运行，只需配置并启用至少一个模型服务（provider）。
- **方便接入编程助手**，提供 Claude Code、OpenCode、Codex、Antigravity CLI 和 DeepSeek Harness 的一键桌面接入与配置指南，支持模型自动发现，并提供可安装的联网搜索、图片与视频 [Agent Skills](docs/guides/zh-CN/integrations.md#install-agent-skills)。
- **支持 SSE 流式输出**，四种接口都可以边生成边返回内容。网关连接 Copilot 时会根据模型能力使用 WebSocket 或 HTTP。连接 Codex 时，流式请求默认使用 WebSocket，也可通过 `useResponsesApiWebSocket` 切换为 HTTP。
- **桌面应用、内置 Web 管理台与用量管控**：提供 Electron 桌面端，并内置面向 Docker / 服务器 / CLI 用户的 **Web 管理台**（`/console`），无需手改 `config.json` 即可管理模型服务、订阅额度、带美元上限的 API Key、Token 用量分析、高级配置、实时日志与编程助手配置。

<a id="desktop-app"></a>

## 桌面应用

更喜欢图形界面？下载安装桌面应用后，就可以登录账号或填写 API Key、一键接入编程客户端、一键启停本地服务，并在同一窗口查看订阅额度、Token 用量、API Key 预算上限、图片/视频创作与请求日志。

https://github.com/user-attachments/assets/c1d32e76-2e16-42a0-8599-0a4eb07ddbc4

<details>
<summary>查看桌面端高清截图（首页、客户端接入、Token 用量、API Key 限额）</summary>

<p align="center">
  <img src="docs/screenshots/desktop-dashboard.png" alt="Copilot API 桌面应用首页" width="49%" />
  <img src="docs/screenshots/desktop-client-integrations.png" alt="Copilot API 桌面应用一键接入编程客户端" width="49%" />
</p>
<p align="center">
  <img src="docs/screenshots/desktop-token-usage.png" alt="Copilot API 桌面应用 Token 用量页" width="49%" />
  <img src="docs/screenshots/desktop-api-keys.png" alt="Copilot API 桌面应用 API Key 与美元消费上限管理" width="49%" />
</p>

</details>

Windows x64（`.exe`）、macOS Apple Silicon（`.dmg`）和 Linux x64（`.AppImage`）安装包发布在 [GitHub Releases](https://github.com/caozhiyuan/copilot-api/releases)。完整配置与高级设置见 [Electron 桌面应用](docs/guides/zh-CN/desktop.md#electron-desktop-app)。

首次下载完整安装包安装后，后续更新通常会使用增量下载，减少下载量。macOS 首次更新若尚无 DMG 缓存，可能会先完整下载一次以建立缓存；缓存不可用或增量下载失败时，会自动回退完整下载。

<a id="web-console"></a>

## 内置 Web 管理台

在网关所在的机器上，打开 `http://localhost:4141/console`。从其他设备访问 Docker、服务器或 NAS 上的网关时，建议通过 HTTPS 反向代理访问，例如 `https://gateway.example.com/console`。远程 HTTP 会明文传输 Admin Key，管理台会显示提示。

- **Admin Key 登录（默认安全关闭）：** 使用 `config.json` 中的 `auth.adminApiKey` 登录（Docker 部署在挂载的 `/data` 目录内）；所有 `/admin/*` 管理接口均严格校验 Admin API Key。
- **远程一站式管理：** 网页端即可启停与配置 Provider、查看订阅额度与 Token 用量统计、管理客户端 API Key 与美元限额、可视化或 JSON 编辑 `config.json` 并热重载配置，以及实时查看网关日志。
- **可视化 Coding Agent 配置生成：** 支持 **Codex、Claude Code、OpenCode、DeepSeek Harness、AGY CLI**，自动带出网关地址、API Key 和可用模型列表，一键复制或下载配置文件及跨平台终端命令（`macOS / Linux` 与 `Windows PowerShell`），不修改服务器本地文件。使用可选的 Agent Skills 时，请先运行生成的环境变量命令，再启动 Codex 或 Claude Code。
- **开箱即用与源码运行：** npm 发布包与 Docker 镜像均已预构建前端资源；本地从源码启动可使用 `bun run start:web`（或先执行 `bun run build:web` 再运行 `bun run start start`）。原有的只读用量看板 `/usage-viewer` 保持兼容不变。

<a id="quick-start"></a>

## 快速开始

请使用已安装下述安全更新的 **Node.js 22.x、24.x 或 26.x**（npx），或 **Bun >= 1.4.4**。使用 GitHub Copilot 时需要相应订阅；也可以配置其他 provider 独立运行。

> [!WARNING]
> **CVE-2026-111497 安全提示：** 受影响的 Node.js 和 Bun 内置 Brotli 解码器存在内存破坏及远程代码执行风险。请将 Node.js 22.x 升级至 **22.23.4 或更高版本**、24.x 升级至 **24.22.1 或更高版本**，或 26.x 升级至 **26.12.1 或更高版本**；Bun 请升级至 **1.4.4 或更高版本**。升级后重启网关；Docker 部署请使用修复后的运行时重新构建并部署镜像。详见 [Node.js 安全公告](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)和 [Bun 安全公告](https://github.com/oven-sh/bun/security/advisories/GHSA-663w-cv8g-jj2p)。

```sh
npx @jeffreycao/copilot-api@latest start
```

服务默认监听 `http://localhost:4141`。也可以先登录 GitHub Copilot 或配置第三方 provider：

```sh
npx @jeffreycao/copilot-api@latest auth login
```

也可以使用 Bun >= 1.4.4 运行，可获得更好的性能：

```sh
bunx --bun @jeffreycao/copilot-api start
```

`--bun` 用于选择 Bun 运行时，日常启动省略 `@latest` 以复用缓存。全局安装与升级方式见 [Bun 使用说明](docs/guides/zh-CN/getting-started.md#using-with-bun)。

> [!NOTE]
> 如需信任系统安装的 CA 证书（例如使用企业 HTTPS 代理时），`npx` 无需额外设置：Node.js >= 22.19.0 启动时会通过 [`tls.setDefaultCACertificates()`](https://nodejs.org/api/tls.html#tlssetdefaultcacertificatescerts) 自动合并系统 CA 证书。只有 Bun 需要在运行 `bunx --bun` 前设置 `NODE_USE_SYSTEM_CA=1`：bash/zsh 使用 `export NODE_USE_SYSTEM_CA=1`，PowerShell 使用 `$env:NODE_USE_SYSTEM_CA="1"`（Bun >= 1.4.4）。
> 桌面应用默认会为启动的服务设置这个变量；如果你已经设置过，则使用你的设置。

验证网关已启动：

```sh
curl http://localhost:4141/v1/models
```

> [!NOTE]
> 保存 Token 用量历史需要 Bun >= 1.4.4，或带内置 `node:sqlite` 的 Node.js（22.13.0 起可用）。请使用上方安全公告中的已修补 Node.js 版本。详见[通过 npx 使用](docs/guides/zh-CN/getting-started.md#using-with-npx)。

接下来可选择 [Claude Code](docs/guides/zh-CN/claude-code.md#using-with-claude-code)、[OpenCode](docs/guides/zh-CN/opencode.md#using-with-opencode)、[Codex](docs/guides/zh-CN/codex.md#using-with-codex)、[Antigravity CLI](docs/guides/zh-CN/agy-cli.md#接入-copilot-api) 或 [DeepSeek Harness](docs/guides/zh-CN/dsh.md#using-with-deepseek-harness) 的接入指南，也可通过 [Docker](docs/guides/zh-CN/docker.md#using-with-docker) 运行。

**Codex 多 Agent 兼容性：** 可通过 [`codexMultiAgentV1`](docs/guides/zh-CN/configuration.md#codex-多-agent-兼容性) 在目录中声明 V1，默认仍为 V2。应用网关配置后需**新建 Codex 会话**。运行中刷新目录不会切换会话已确定的版本，恢复旧会话也会沿用已记录的版本；CLI 显式配置可能优先。

<a id="compatibility"></a>

## 兼容性

客户端统一连接网关的本地地址。网关根据所选模型，将请求发给 GitHub Copilot、Codex、xAI 或其他已配置的模型服务；双方协议不同时，由网关负责转换。

**客户端 / 协议矩阵**（文档提供的接入方式）

| 客户端 | Chat Completions | Responses | Anthropic Messages | Gemini REST | 推荐 |
|---|:---:|:---:|:---:|:---:|---|
| Claude Code | — | — | ✅ 原生 / 适配 | — | Anthropic Messages |
| OpenCode | ✅ 原生 | ✅ 原生 / 适配 | ✅ 原生 / 适配 | — | v2：Responses；v1：Messages |
| Codex | — | ✅ 原生 / 适配 | — | — | Responses |
| [Antigravity CLI（agy）](docs/guides/zh-CN/agy-cli.md#接入-copilot-api) | — | — | — | ✅ 原生 / 适配 | Gemini REST |
| DeepSeek Harness | — | ✅ 原生 / 适配 | ✅ 原生 / 适配 | — | Responses |
| OpenAI 兼容客户端 | ✅ 原生 | ✅ 原生 / 适配 | — | — | Chat Completions |
| Anthropic 兼容客户端 | — | — | ✅ 原生 / 适配 | — | Anthropic Messages |

**模型服务与接口。** 能用哪些接口，取决于具体模型。Chat Completions 需要模型服务原生支持。Responses、Messages 和 Gemini REST 可以通过网关适配其他协议。内置 `codex` provider 原生使用 Responses。第三方 provider 可选择 `anthropic`、`openai-compatible`、`openai-responses` 或 `google`（原生 Gemini REST），也可按模型覆盖。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [安装与启动](docs/guides/zh-CN/getting-started.md) | 环境要求、项目概览、npx 与源码运行、不登录 Copilot 使用其他模型服务，以及网关 API Key 配置 |
| [Claude Code](docs/guides/zh-CN/claude-code.md) | settings.json、网关模型发现、模型映射、自动压缩窗口与 WebSearch 行为 |
| [OpenCode](docs/guides/zh-CN/opencode.md) | v2 Responses 插件与自动模型发现、原生压缩、模型能力与价格、上下文上限，以及 v1 Anthropic SDK 配置 |
| [Codex](docs/guides/zh-CN/codex.md) | 完整的 `config.toml` provider 配置块、`GITHUB_COPILOT_API_KEY` 环境变量设置、自动审核模型映射、生成 `model_catalog.json`，以及合并后的模型选择器目录与协议适配 |
| [AGY CLI](docs/guides/zh-CN/agy-cli.md) | Gemini 网关接入、跨平台配置与 [AGY CLI Statusline](docs/guides/zh-CN/agy-cli.md#agy-cli-statusline) |
| [DeepSeek Harness](docs/guides/zh-CN/dsh.md) | 安装 `dsh-copilot-api`、保存网关 API 密钥，并选择 Responses 或 Messages |
| [Docker](docs/guides/zh-CN/docker.md) | Docker Compose 快速启动、`/data` 持久化挂载与属主修复、支持的环境变量，以及监听所有网卡地址 |
| [桌面应用](docs/guides/zh-CN/desktop.md) | Copilot 登录、Codex OAuth 账号切换、API Key provider、一键启停、共享模型映射、高级设置与各平台安装包 |
| [插件与工具搜索](docs/guides/zh-CN/integrations.md) | Responses `tool_search` MCP 桥接（opencode v2 已通过 Code Mode 延迟加载工具，不需要）、Claude Code 的 `agent-inject` 与 `tool-search` 市场插件，以及 OpenCode 会话追踪插件 |
| [Agent Skills](docs/guides/zh-CN/integrations.md#install-agent-skills) | 将搜索、图片和视频技能安装到用户目录 |
| [网关事件插件](docs/guides/zh-CN/gateway-plugins.md) | 编写服务端监控插件，获取请求状态、耗时和用量 |
| [用量监控](docs/guides/zh-CN/usage.md) | 用量面板地址与查询参数、时间范围选择、Copilot 配额进度、Token 与成本指标卡、趋势图，以及分页的请求事件列表 |
| [命令行参考](docs/guides/zh-CN/cli.md) | 命令结构、全局选项，以及 `start`、`auth`、`debug` 子命令的完整参数与使用示例 |
| [配置参考](docs/guides/zh-CN/configuration.md) | `config.json` 全部配置项：网关与管理 API Key、provider 定义、模型映射、WebSocket 与 HTTP 传输、超时与上下文管理 |
| [API 与认证](docs/guides/zh-CN/api.md) | 支持的认证请求头与 CORS 规则、OpenAI / Codex 后端 / Anthropic 端点、用量监控接口与管理配置接口 |
| [故障排查](docs/guides/zh-CN/troubleshooting.md) | Copilot 模型列表中缺少 Claude 模型的处理方法 |

使用 GitHub Copilot 前请阅读 [GitHub Copilot 安全提示](NOTICE.md#github-copilot-security-notice)。

## 支持项目

如果 Copilot API 改善了你的 AI 编程体验，欢迎在 [GitHub](https://github.com/caozhiyuan/copilot-api) 点个 ⭐ 支持项目！
