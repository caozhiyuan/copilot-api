# Copilot API

用已有的订阅和 API Key，在 **Claude Code、Codex、OpenCode 和 Antigravity CLI** 里使用你喜欢的模型。Copilot API 在本地运行，让这些编程助手通过同一个地址连接多家模型服务。

**没有 GitHub Copilot 订阅也能用。** 比如，你可以用自己的 DeepSeek API Key 把 Claude Code 接到 DeepSeek。

<p align="center">
  <strong><a href="https://github.com/caozhiyuan/copilot-api/releases">下载桌面端</a></strong> &middot;
  <a href="https://caozhiyuan.github.io/copilot-api/home/zh/">中文官网</a> &middot;
  <a href="#desktop-app">观看演示</a> &middot;
  <a href="#cli">命令行</a> &middot;
  <a href="docs/guides/zh-CN/docker.md#using-with-docker">Docker</a> &middot;
  <a href="docs/guides/zh-CN/README.md">项目文档</a> &middot;
  <a href="README.md">English</a>
</p>

<p align="center">
  Windows x64 (.exe) &middot; macOS Apple Silicon (.dmg) &middot; Linux x64 (.AppImage)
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
  <img src="docs/hero/copilot-api-hero.svg" alt="编程助手通过 Copilot API 连接多家模型服务" width="1600" />
</p>

<a id="highlights"></a>

## 功能亮点

- **一个地址，四种接口**，支持 OpenAI 兼容的 Chat Completions（`/v1/chat/completions`）、OpenAI Responses（`/v1/responses`）、Anthropic 兼容的 Messages（`/v1/messages`）和 Gemini REST（`/v1beta/models` 下的接口）。
- **支持多家模型服务**：可使用 GitHub Copilot、内置 Codex 和 xAI，也可接入 Kimi、DeepSeek、阿里云百炼（DashScope）、OpenRouter、OpenCode Go、Google Gemini 等服务。先登录账号或填写 API Key，再启动网关。不使用 GitHub Copilot 也可以运行，只需配置并启用至少一个模型服务（provider）。
- **方便接入编程助手**，提供 Claude Code、OpenCode、Codex、Antigravity CLI 和 DeepSeek Harness 的一键桌面接入与配置指南，支持模型自动发现，并提供可安装的联网搜索、图片与视频 [Agent Skills](docs/guides/zh-CN/integrations.md#install-agent-skills)。
- **流式输出与 WebSocket**：四种接口都支持 SSE 流式输出，上游支持 WebSocket 时网关会自动使用。
- **桌面应用、内置 Web 管理台与用量管控**：提供 Electron 桌面端，并内置面向 Docker / 服务器 / CLI 用户的 **Web 管理台**（`/console`），无需手改 `config.json` 即可管理模型服务、订阅额度、带美元上限的 API Key、Token 用量分析、高级配置、实时日志与编程助手配置。

<a id="quick-start"></a>

## 快速开始

### 桌面端

1. [下载并安装 Copilot API](docs/guides/zh-CN/desktop.md#electron-desktop-app)。桌面端已内置 Node.js，无需单独安装。
2. 登录账号或填写模型服务的 API Key，启动网关。在「客户端接入」里选择已安装的编程助手和模型，应用配置。
3. 重启编程助手，发送一条消息。在仪表盘查看这次请求和 Token 用量。

<a id="cli"></a>

### 命令行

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
> 使用企业 HTTPS 代理？`npx` 会自动信任系统 CA 证书。使用 Bun 时，需在运行 `bunx --bun` 前设置 `NODE_USE_SYSTEM_CA=1`（bash/zsh：`export NODE_USE_SYSTEM_CA=1`；PowerShell：`$env:NODE_USE_SYSTEM_CA="1"`）。桌面应用会自动设置。

验证网关已启动：

```sh
curl http://localhost:4141/v1/models
```

接下来可选择 [Claude Code](docs/guides/zh-CN/claude-code.md#using-with-claude-code)、[OpenCode](docs/guides/zh-CN/opencode.md#using-with-opencode)、[Codex](docs/guides/zh-CN/codex.md#using-with-codex)、[Antigravity CLI](docs/guides/zh-CN/agy-cli.md#接入-copilot-api) 或 [DeepSeek Harness](docs/guides/zh-CN/dsh.md#using-with-deepseek-harness) 的接入指南，也可通过 [Docker](docs/guides/zh-CN/docker.md#using-with-docker) 运行。

## 桌面应用与内置 Web 管理台

两种界面都能配置模型服务、选择可用模型、查看订阅额度和 Token 用量、为每个 API Key 设置美元消费上限，还能在线编辑配置并实时查看日志。

<a id="desktop-app"></a>

### 桌面应用

从 [GitHub Releases](https://github.com/caozhiyuan/copilot-api/releases) 下载桌面应用，支持 Windows x64（`.exe`）、macOS Apple Silicon（`.dmg`）和 Linux x64（`.AppImage`）。登录账号或填写 API Key 后，即可启动本地网关、一键接入编程助手，或在应用内生成图片和视频。详见[桌面应用指南](docs/guides/zh-CN/desktop.md#electron-desktop-app)。

https://github.com/user-attachments/assets/f8698a67-6a53-4446-934d-cd5748daf0b6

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

<a id="web-console"></a>

### 内置 Web 管理台

在网关所在的机器上打开 <http://localhost:4141/console>，使用 `config.json` 中的 `auth.adminApiKey` 登录。Docker 部署的配置文件位于 `/data/config.json`。如果只需查看用量，可以打开 `/usage-viewer`。

- **远程访问**时，请使用 HTTPS 反向代理，例如 `https://gateway.example.com/console`。通过 HTTP 远程登录会明文传输 Admin Key。
- **接入编程助手**时，可复制或下载 Codex、Claude Code、OpenCode、DeepSeek Harness 和 AGY CLI 的配置及终端命令。使用 Agent Skills 前，请先运行生成的环境变量命令，再启动 Codex 或 Claude Code。
- **从源码运行**时，使用 `bun run start:web` 构建管理台并启动网关。npm 包和 Docker 镜像已包含管理台。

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
| [多实例部署](docs/guides/zh-CN/cluster.md) | 使用 `-native-cluster` Docker 镜像运行多个网关，共享 PostgreSQL 和 Redis，并通过 NGINX 实现粘性路由 |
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
