# Copilot API

用已有的订阅和 API Key，在 **Claude Code、Codex、OpenCode 和 Antigravity CLI** 里使用你喜欢的模型。Copilot API 在本地运行，让这些编程助手通过同一个地址连接多家模型服务。

用手机打开 [Copilot Remote](#remote)，就能继续电脑上的 Codex 会话，查看任务进度并处理审批。

[发送第一条请求，确认实际使用的模型](https://caozhiyuan.github.io/copilot-api/zh/guides/codex-copilot/)。教程以 Codex + GitHub Copilot 为例，接入 DeepSeek 或 OpenCode Go API Key 等其他模型服务时也可参考相同的配置与验证流程。

<p align="center">
  <a href="#cli">用 npx / bunx 启动</a> &middot;
  <a href="https://github.com/caozhiyuan/copilot-api/releases">下载桌面端</a> &middot;
  <a href="docs/guides/zh-CN/docker.md#using-with-docker">Docker</a> &middot;
  <a href="https://caozhiyuan.github.io/copilot-api/zh/">中文官网</a> &middot;
  <a href="#desktop-app">观看演示</a> &middot;
  <a href="#remote">Remote</a> &middot;
  <a href="docs/guides/zh-CN/README.md">项目文档</a> &middot;
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jeffreycao/copilot-api"><img src="https://img.shields.io/npm/v/@jeffreycao/copilot-api.svg" alt="npm version"></a>
  <a href="https://github.com/caozhiyuan/copilot-api/blob/dev/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
  <a href="https://github.com/caozhiyuan/copilot-api/stargazers"><img src="https://img.shields.io/github/stars/caozhiyuan/copilot-api.svg" alt="GitHub stars"></a>
  <a href="https://x.com/JeffreyCao0"><img src="https://img.shields.io/badge/X-@JeffreyCao0-000000?logo=x&logoColor=white" alt="在 X 上关注 @JeffreyCao0"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-%3E%3D1.4.4-orange.svg" alt="Bun >= 1.4.4"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node-22%20%7C%2024%20%7C%2026-green.svg" alt="Node.js 22、24 或 26"></a>
</p>

<p align="center">
  <img src="docs/hero/copilot-api-hero.svg" alt="编程助手通过 Copilot API 连接多家模型服务" width="1600" />
</p>

<a id="quick-start"></a>

## 快速开始

<a id="cli"></a>

### 命令行

使用 `npx` 需要 Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`，使用 `bunx` 需要 Bun 1.4.4 或更高版本。

```sh
npx @jeffreycao/copilot-api@latest start
```

也可以使用 Bun >= 1.4.4 运行，可获得更好的性能：

```sh
bunx --bun @jeffreycao/copilot-api start
```

`--bun` 用于选择 Bun 运行时，日常启动省略 `@latest` 以复用缓存。全局安装与升级方式见 [Bun 使用说明](docs/guides/zh-CN/getting-started.md#using-with-bun)。

首次启动时，如果还没有配置模型服务，按提示完成设置。网关启动后，打开 [Web 管理台](http://localhost:4141/console) 管理客户端密钥和模型服务，再到「客户端接入」生成编程助手的配置。

### 桌面端

1. [下载桌面端](docs/guides/zh-CN/desktop.md#electron-desktop-app)。已内置 Node.js，无需单独安装。
2. 如需单独统计用量或设置消费上限，可先创建客户端 API Key。接入模型服务时，登录账号或填写模型服务的 API Key，再启动网关。
3. 在「客户端接入」中选择编程助手和模型，应用配置。如果创建了客户端密钥，请给编程助手使用这把密钥，而不是模型服务的密钥。
4. 重启编程助手，发一条消息，在「Token 用量」中找到这条请求。

### Docker

按照 [Docker 部署指南](docs/guides/zh-CN/docker.md#using-with-docker) 使用 Docker Compose 启动网关。

<a id="copilot-remote"></a>

### Remote

在手机或电脑浏览器中继续本地 Codex 任务，实时查看进度、处理审批和历史会话。Copilot Remote 是独立的 Bun 包（目前仅支持 Codex）；个人使用推荐 Tailscale Serve，无需手动配置证书。

[Tailscale 快速开始](packages/remote/README.zh-CN.md#tailscale-quick-start) · [观看手机端演示（英文，41 秒）](packages/remote/README.zh-CN.md#mobile-demo)

<a id="highlights"></a>

## 功能亮点

- **一个地址，四种接口**，支持 OpenAI 兼容的 Chat Completions（`/v1/chat/completions`）、OpenAI Responses（`/v1/responses`）、Anthropic 兼容的 Messages（`/v1/messages`）和 Gemini REST（`/v1beta/models` 下的接口）。
- **支持多家模型服务**：可使用 GitHub Copilot、内置 Codex 和 xAI，也可接入 Kimi、DeepSeek、阿里云百炼（DashScope）、OpenRouter、OpenCode Go、Google Gemini 等服务。先登录账号或填写 API Key，再启动网关。不使用 GitHub Copilot 也可以运行，只需配置并启用至少一个模型服务（provider）。
- **方便接入编程助手**，提供 Claude Code、OpenCode、Codex、Antigravity CLI 和 DeepSeek Harness 的一键桌面接入与配置指南，支持模型自动发现，并提供可安装的联网搜索、图片与视频 [Agent Skills](docs/guides/zh-CN/integrations.md#install-agent-skills)。
- **远程控制**：通过获授权的浏览器控制 Codex，支持最多四个并行任务。ChatGPT 用户也可在功能可用且组织允许时使用 [Codex 官方远程方案](https://developers.openai.com/blog/mastering-codex-remote-for-engineering)。
- **模型映射**：给兼容的上游模型设置同一个别名，再选择故障转移或会话均衡，无需在客户端更换模型名。
- **请求追踪与用量**：在请求追踪中查看实际使用的模型、重试记录和首个 Token 耗时；按客户端密钥统计费用，或将筛选后的用量摘要导出为 PNG 分享。
- **流式输出与 WebSocket**：四种接口都支持 SSE 流式输出，上游支持 WebSocket 时网关会自动使用。

## 桌面应用与 Web 管理台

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

### Web 管理台

在网关所在的机器上打开 <http://localhost:4141/console>，使用 `config.json` 中的 `auth.adminApiKey` 登录。Docker 部署的配置文件位于 `/data/config.json`。可按需在登录页选择「仅查看用量」，或直接打开[用户中心](http://localhost:4141/console/usage)并填写普通 API Key。这里提供只读用量、可用模型、订阅额度和客户端接入配置。桌面端启动服务后，可在看板的「服务地址」旁打开 Web 管理台。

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
| [远程控制](packages/remote/README.zh-CN.md) | 独立 Remote 安装、私有 Tailscale 快速接入、HTTPS 与客户端证书 |
| [插件与工具搜索](docs/guides/zh-CN/integrations.md) | Responses `tool_search` MCP 桥接（opencode v2 已通过 Code Mode 延迟加载工具，不需要）、Claude Code 的 `agent-inject` 与 `tool-search` 市场插件，以及 OpenCode 会话追踪插件 |
| [Agent Skills](docs/guides/zh-CN/integrations.md#install-agent-skills) | 将搜索、图片和视频技能安装到用户目录 |
| [网关事件插件](docs/guides/zh-CN/gateway-plugins.md) | 编写服务端监控插件，获取请求状态、耗时和用量 |
| [用量监控](docs/guides/zh-CN/usage.md) | 用量面板地址与查询参数、时间范围选择、Copilot 配额进度、Token 与成本指标卡、趋势图，以及分页的请求事件列表 |
| [命令行参考](docs/guides/zh-CN/cli.md) | 命令结构、全局选项，以及 `start`、`auth`、`debug` 子命令的完整参数与使用示例 |
| [配置参考](docs/guides/zh-CN/configuration.md) | `config.json` 全部配置项：网关与管理 API Key、provider 定义、模型映射、WebSocket 与 HTTP 传输、超时与上下文管理 |
| [API 与认证](docs/guides/zh-CN/api.md) | 支持的认证请求头与 CORS 规则、OpenAI / Codex 后端 / Anthropic 端点、用量监控接口与管理配置接口 |
| [故障排查](docs/guides/zh-CN/troubleshooting.md) | 常见问题及解决方法 |

查看[隐私与安全](https://caozhiyuan.github.io/copilot-api/zh/privacy/)，了解数据去向、保留期限和清理方法。发现漏洞请[私下报告](SECURITY.md)。

使用 GitHub Copilot 前请阅读 [GitHub Copilot 安全提示](NOTICE.md#github-copilot-security-notice)。

## 支持项目

如果 Copilot API 改善了你的 AI 编程体验，欢迎在 [GitHub](https://github.com/caozhiyuan/copilot-api) 点个 ⭐ 支持项目！
