# 故障排查

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/troubleshooting.md)

<a id="troubleshooting"></a>

## 故障排查

### 使用企业 HTTPS 代理

`npx` 会自动信任系统 CA 证书。使用 Bun 时，需在运行 `bunx --bun` 前设置 `NODE_USE_SYSTEM_CA=1`：

```sh
export NODE_USE_SYSTEM_CA=1
```

Windows PowerShell 请使用：

```powershell
$env:NODE_USE_SYSTEM_CA = "1"
```

桌面应用会自动设置。

### Copilot 模型列表中没有 Claude 模型

GitHub Copilot 返回的模型列表可能因网关所在的网络位置而不同。如果 Copilot 账号已启用 Claude 模型，但 `/v1/models` 中没有任何 `claude-*` 模型，且请求这些模型失败（例如返回 `model_not_supported`），请让网关通过代理访问上游并重启：

```sh
HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890 npx @jeffreycao/copilot-api@latest start --proxy-env
```

Windows PowerShell 请使用以下写法：

```powershell
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:HTTP_PROXY = "http://127.0.0.1:7890"
npx @jeffreycao/copilot-api@latest start --proxy-env
```

请替换成你的代理地址。网关在启动时加载 Copilot 模型列表，之后约每 30 分钟刷新。使用 Codex 远程模型目录时，重新加载目录即可；只有配置了本地 `model_catalog_json` 时，才需要重新[生成目录文件](codex.md#一键生成-model_catalogjson)。

### 客户端提示 401 或认证失败

先检查客户端填写的密钥：如果网关配置了 `auth.apiKeys`，应填写其中一个网关 API Key，不能继续使用 `dummy`，也不能用模型服务的 API Key 替代。`/admin/*` 接口则需要单独的 `auth.adminApiKey`。

### 已配置的模型没有出现在客户端列表中

检查该 provider 是否启用，以及“Coding Agent 展示模型”（`agentsModels`）是否包含目标模型。空数组会隐藏该服务的模型。Codex、Claude Code 和 DeepSeek 不显示仅输出图片的模型；OpenCode 可以显示。普通模型列表与客户端专用列表的筛选规则不同，见[模型发现说明](api.md#模型发现来源)。

### Codex 提示 `input item does not belong to this connection`

即使两个账号使用同一个 GitHub 域名，Copilot 也可能拒绝其他账号生成的对话记录。要继续原会话，请[切回原账号](cli.md#github-copilot-账号)。如果继续使用新账号，请**新建 Codex 会话**，不要恢复旧会话或从中创建分支。只带入获准与新账号共享的内容摘要。

如果没有切换账号，可能是较早的对话记录已过期。在该会话中运行 `/compact`，等压缩完成后再重试。

### Codex 无法验证 `amsg_` 消息的加密内容

如果 `amsg_` 消息出现 `encrypted content hydration failed` 错误，可能是多 Agent V2 的消息兼容性问题。启用 [`codexMultiAgentV1`](configuration.md#codex-多-agent-兼容性)，应用网关配置并刷新 Codex 模型目录。如果使用 `model_catalog_json`，请[重新生成目录文件](codex.md#一键生成-model_catalogjson)。

请**新建会话**。V1 使用明文任务消息，不能修复已加密的历史记录。恢复旧会话或从中创建分支时，仍可能沿用 V2。

### 截图较多时 Codex 提示上下文已满

即使尚未达到模型的 token 上限，重连后重新发送内联图片也可能超过 Copilot Responses WebSocket 的 16 MiB 消息上限。可先运行 `/compact`，再重试。

如果组织允许将图片上传到 GitHub，可在 **高级配置 → 请求设置** 中开启 **Copilot Responses 图片附件上传**（[`useCopilotResponsesImageUploads`](configuration.md#协议推理与连接)）。网关可为新一轮对话中受支持的图片（包括工具返回的图片）复用附件链接。没有缓存链接的旧图片仍以内联方式发送。

### 使用代理后 WebSocket 请求仍失败

如果目标模型支持 HTTP Responses 接口，可将 `config.json` 中的 `useResponsesApiWebSocket` 设为 `false`，应用配置后改走 HTTP。如果模型只支持 WebSocket，需要换用允许 WebSocket 的代理或网络；网关不会在 WebSocket 失败后自动改用 HTTP 重试。详见[连接设置](configuration.md#协议推理与连接)。
