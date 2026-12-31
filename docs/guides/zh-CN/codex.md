# Codex

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/codex.md)

<a id="using-with-codex"></a>

## 与 Codex 一起使用

在 Codex 中添加网关地址和密钥，即可使用网关提供的模型。

推荐使用 Codex `0.160.0` 或更高版本：这些客户端会从 `model_catalog_url` 加载模型目录，因此本地 `model_catalog_json` 文件是可选的。

桌面端 **客户端接入 → Codex** 按 **模型**、**沙箱与审批**、**搜索** 和 **Features** 分组。选择模型后会联动更新可选思考程度，默认使用该模型支持的最高思考档位（支持时为 `max`）；`ultra` 作为独立执行模式保留为可选项。已有配置会从 `config.toml` 回显，保存前可自行修改。Features 开关在未配置时默认为 `daemon_auto_start = true`、`default_mode_request_user_input = true`、`prevent_idle_sleep = true`。

桌面端和 Web Console 都可以填写 Codex 上下文窗口，单位为 token，接入模板默认 `400000`。请按所选模型和网关实际支持的大小填写；改大不会提高上游模型的容量。

**展开回合详情** 默认勾选（`[tui] collapse_turn_details = false`），取消勾选可折叠回合详情。桌面端会从 `config.toml` 回显已有设置。

本项目的一键接入独立设置沙箱与审批策略。Codex Desktop 的 **Full access** 预设会同时选中 `danger-full-access` 和 `never`；使用 `never` 时，不会发起审批请求，`auto_review` 也就不会被调用。

### Codex `config.toml` 参考配置

在 `~/.codex/config.toml` 中加入：

```toml
model = "gpt-6.1-sol"
model_reasoning_effort = "max"
model_provider = "copilot_api"
model_reasoning_summary = "auto"
plan_mode_reasoning_effort = "max"
# 上下文窗口和自动压缩阈值（单位：token）可自行调整。
# ChatGPT 账号登录的 Codex，输入超过 272000 token 不加收长上下文费用。
# API Key 调用则适用独立的 OpenAI API 定价。
model_context_window = 400000
# 沙箱选项："read-only"、"workspace-write"、"danger-full-access"。
sandbox_mode = "danger-full-access"
# 审批策略选项："on-request"、"never"。
approval_policy = "on-request"
# 审核者仅处理符合条件的审批请求；"never" 不会发起审批。
# 审批审核者选项："user"、"auto_review"。
approvals_reviewer = "auto_review"
suppress_unstable_features_warning = true
# 网页搜索选项："disabled"、"cached"、"indexed"、"live"。
web_search = "live"
service_tier = "default"
# 可选：Codex 0.160.0+ 使用下方配置的远程目录。仅当需要使用由
# docs/generate-model-catalog.sh 生成的本地完整目录时，才取消下一行注释。
# model_catalog_json = "model_catalog.json"

[model_providers.copilot_api]
name = "OpenAI"
base_url = "http://localhost:4141"
model_catalog_url = "http://localhost:4141/models"
env_key = "GITHUB_COPILOT_API_KEY"
requires_openai_auth = true
supports_websockets = false
supports_standalone_web_search = true
wire_api = "responses"
http_headers = { "x-codex-client" = "codex" }
request_max_retries = 3
stream_max_retries = 3
stream_idle_timeout_ms = 300000

[features]
remote_compaction_v2 = true
api_key_model_discovery = true
default_mode_request_user_input = true
standalone_web_search = true
daemon_auto_start = true
prevent_idle_sleep = true
defer_mailbox_preemption = true
instant_interrupt = false
unified_image_budget = false

[desktop]
enabled-reasoning-efforts = ["low", "medium", "high", "xhigh", "ultra", "max"]

[tui]
collapse_turn_details = false

[analytics]
enabled = false
```

沙箱、审批审核者和搜索模式的含义见[官方配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)。思考程度选项取决于所选模型。

> [!NOTE]
> `name` 一定要配置为 `"OpenAI"`。
>
> 此请求头仅供网关识别 Codex 协议；即使 Copilot Remote、T3 Code 等客户端使用自己的 User-Agent，也能使用 Codex 模型目录和 Responses 兼容适配。桌面端和 Web Console 的接入配置会自动添加它。已有 `http_headers` 时，直接合并此条目，保留其他请求头。
>
> **GitHub Copilot 用户需在 `[features]` 中设置 `instant_interrupt = false`**，或在 ChatGPT Desktop 的 **Settings → General → Follow-up behavior** 中选择 **Queue**。这样插话会走常规 steer 路径，等待当前模型响应完成，保留 WebSocket 复用和增量续接的机会。
>
> `unified_image_budget = false` 会让 Codex 使用旧版图片缩放规则，有助于避免带图请求超过 GitHub Copilot 的请求体限制。此开关对当前 Codex 配置全局生效，不是模型目录中的模型级设置。
>
> **多 Agent 混用：** 在网关配置或桌面端高级配置中开启 [`codexMultiAgentV1`](configuration.md#codex-多-agent-兼容性)，使用 V1 明文任务消息混用 GPT 与第三方模型，避开 V2 的 GPT 原生加密消息兼容限制。默认 V2，切换后需新建会话。
>
> **GitHub Copilot 多 Agent V2：** 在 `[features]` 中启用 `defer_mailbox_preemption = true`，避免子 Agent 消息抢占、提前中断当前响应。
>
> 使用 Codex 需先通过 ChatGPT 或 API Key 登录。`requires_openai_auth = true` 用于在 UI 中显示登录账号信息，ChatGPT 登录时还可显示额度和订阅信息；请求鉴权仍优先使用 `env_key`。如需绕过 Codex 客户端的账号限制，可尝试设为 `false`。注意：设为 `false` 后，桌面应用会隐藏 Remote（**Settings → Connections** 中的 **Control this Mac**）（[openai/codex#36879](https://github.com/openai/codex/issues/36879)）。
>
> `GITHUB_COPILOT_API_KEY` 用于网关鉴权。填写任一[网关 API Key](cli.md#auth-命令选项)；未配置 Key 时，填写任意非空占位值即可。未设置时，Codex 会报 `Missing environment variable` 错误。

### ChatGPT Desktop 中的 Codex

ChatGPT Desktop 中的 Codex 与 Codex CLI 读取同一个 `~/.codex/config.toml`，因此上述配置同样会将它连接到网关。这不包括 ChatGPT Desktop 或 chatgpt.com 中的普通 ChatGPT 对话：它们始终使用 OpenAI 服务器和你的 ChatGPT 登录。

经网关发出的请求消耗所选上游账号的额度。如果请求走内置的 `codex` 提供商（Codex OAuth），则使用为该提供商授权的 ChatGPT 账号的额度。

### 设置 `GITHUB_COPILOT_API_KEY` 环境变量

网关未配置 API Key 时，可使用 `dummy` 占位；启用鉴权时请换成实际 API Key。

**macOS（终端）：**

```sh
launchctl setenv GITHUB_COPILOT_API_KEY dummy
```

此命令设置当前用户登录会话的环境变量，供之后从 Dock/Finder 启动的应用读取。设置后完全退出（`⌘Q`）并重新打开 Codex；使用 CLI 时也需完全退出并重新打开终端应用。注销或重启 macOS 后需重新执行。

**Linux（终端）：**

在所用 shell 的启动文件中加入以下行（Bash 为 `~/.bashrc`，Zsh 为 `~/.zshrc`），然后重新打开终端：

```sh
export GITHUB_COPILOT_API_KEY=dummy
```

该配置会长期生效。修改已有值后还需完全退出并重新打开 Codex。

**Windows（CMD / PowerShell）：**

```sh
setx GITHUB_COPILOT_API_KEY dummy
```

此命令保存当前用户的环境变量。设置后完全退出并重新打开 Codex 或终端，使新环境变量生效。

### 自动审核模型映射

通过顶层 GitHub Copilot 路由使用 `approvals_reviewer = "auto_review"` 时，在网关 `config.json` 中加入以下映射：

```json
{
  "modelMappings": {
    "codex-auto-review": "gpt-6-luna"
  }
}
```

也可配置为 `"codex-auto-review": "codex/codex-auto-review"`，使用内置 `codex` provider。

### 一键生成 `model_catalog.json`

需要完整模型列表或使用 Codex `0.160.0` 之前的版本时，可以使用本地目录文件。生成脚本会发送 `x-full-model-catalog: true`，Codex `0.166.0` 及以上版本也可在目录请求中发送这个请求头。网关在本地处理该请求头，跳过大小和默认模型排除限制，并遵守 provider 启停状态、`agentsModels` 名单和仅输出图片模型的过滤规则。Provider 名单设置详见[配置说明](configuration.md)。

启动网关，安装 `curl` 及 Bun 或 Node.js，然后在仓库根目录运行[生成脚本](../../generate-model-catalog.sh)：

```sh
sh docs/generate-model-catalog.sh
```

默认连接 `http://localhost:4141`，输出至 `$HOME/.codex/model_catalog.json`；如需自定义，依次追加网关地址和输出路径参数。

- **鉴权：** 网关启用鉴权时，运行脚本前设置 `GITHUB_COPILOT_API_KEY`。
- **配置：** 生成后取消 `model_catalog_json` 的注释，并填入文件的绝对路径。
- **更新：** 网关模型或 provider 变化后，重新运行脚本并重启 Codex。

### Codex 模型目录与协议适配

对于低于 `0.166.0` 的 Codex 版本和无法识别版本的请求，网关会将目录 JSON 限制在 1 MiB。应用上限时，网关优先保留 `agentsModels` 显式选中的模型，并跳过超出剩余空间的条目。

Codex 客户端目录始终排除仅输出图片的模型，即使 `agentsModels` 显式选择也不会展示；支持图片输入的聊天模型仍可按筛选规则展示。OpenCode 可以通过同一份名单发现仅输出图片的模型；普通聚合目录也包含图片模型，不受 `agentsModels` 限制。

当 `modelMappings` 已将裸名 `model` 映射到同一个 `codex/model` 时，Codex 目录会省略重复的 `codex/model` 条目并保留裸名的完整元数据。默认的 `codex-auto-review` 和 `gpt-reserve` 映射也适用。显式前缀调用继续可用；映射到其他模型或 provider 时保留前缀条目。

使用 DeepSeek 等 Messages 适配模型后，自动审批可能将历史发送给 `codex-auto-review`。网关会把自身生成的压缩检查点还原为文本摘要再转发，保留审批所需的前文，避免 Codex 将摘要包装误当成原生密文而报 `invalid_encrypted_content`。此转换也适用于其他原生 Responses 模型；真正由上游加密的检查点仍原样透传。

模型目录会按客户端版本适配：Codex `0.160.0` 及以上版本使用规范字段 `model_messages.instructions_template`，不再返回重复的旧字段 `base_instructions`；较旧客户端保留兼容字段。

Codex 模型选择界面会展示网关已配置 provider 提供的模型：

<img src="../../screenshots/codex-models.png" alt="Codex 模型选择界面展示网关提供的模型列表" width="900" />

下载[交互式流程图（英文）](../en/codex-astra.html)并在浏览器中打开，即可对比 GPT-6.3 Astra 的 Ultra 和 Persistent 模式如何处理同一项任务。

### Codex provider 价格估算

内置 `codex` provider 展示的是按照 [ChatGPT Enterprise Token 美元费率表](https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing)计算的 **USD 费用估算**，不代表订阅套餐实际扣费、Credit 扣减或额度消耗。**使用 ChatGPT 账号登录的 Codex**，即使输入超过 272K tokens，也按相同的输入、缓存输入和输出标准费率计算，**不会因长上下文加价**；Codex 也不单独收取缓存写入费用。[Enterprise Credit 费率表](https://help.openai.com/en/articles/11481834-chatgpt-rate-card-business-enterpriseedu-credit-based-pricing) 同样明确了该长上下文例外。使用 API Key 的 Codex 则适用 [OpenAI API 定价](https://developers.openai.com/api/docs/pricing)，可能产生长上下文附加费用。

上述 USD 估算按请求中的 `service_tier` 计算。订阅面板显示 Codex 会员类型为 `ent26` 时，`fast` / `priority` 使用 1×。其他或未知会员类型使用 2×。GPT-6.2 Sol 和 GPT-6.2 Astra 的 `ultrafast` 截至太平洋时间 2027 年 2 月 28 日使用 3×，3 月 1 日起使用 6×。其他模型的 `ultrafast` 使用 6×。其余 tier 使用标准价格。订阅内含额度和 Credit 消耗可能采用不同的倍率。上游响应返回 `default` 不会覆盖请求中的 tier。

---
