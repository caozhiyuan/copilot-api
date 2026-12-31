# 配置参考

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/configuration.md)

<a id="configuration-configjson"></a>

## 配置（config.json）

多数配置保持默认即可。需要调整时，找到对应配置项，只修改需要的字段。provider 指模型服务，例如 Codex、DeepSeek 或 DashScope。

- **位置：** Linux/macOS 为 `~/.local/share/copilot-api/config.json`，Windows 为 `%USERPROFILE%\.local\share\copilot-api\config.json`。
- **默认配置示例：**
  ```json
  {
    "auth": {
      "apiKeyConfigs": []
    },
    "providers": {},
    "modelMappings": {
      "codex-auto-review": "codex/codex-auto-review",
      "gpt-reserve": "codex/gpt-reserve"
    },
    "smallModels": {
      "codex": "gpt-6-luna",
      "copilot": "gpt-6-luna"
    },
    "showSingleProviderModelSuffix": true,
    "contextManagement": {
      "messages": true,
      "responses": false
    },
    "opencodeModelContextWindow": 400000,
    "modelResponsesApiCompactThresholds": {
      "gpt-5.4": 217600,
      "gpt-5.5": 217600
    },
    "useMessagesApi": true,
    "useResponsesApiWebSocket": true,
    "useCopilotChatImageUploads": false,
    "useCopilotResponsesImageUploads": false,
    "responsesImageSoftLimit": 45,
    "codexMultiAgentV1": false,
    "noEncryptedOutputModels": [],
    "upstreamTransport": {
      "codexCatalogTimeoutMs": 4000,
      "headersTimeoutMs": 300000,
      "streamInactivityTimeoutMs": 300000,
      "websocketOpenTimeoutMs": 30000,
      "websocketPoolIdleTimeoutMs": 270000,
      "websocketMaxBufferedBytes": 8388608,
      "websocketMaxBufferedMessages": 1024,
      "zstdMaxOutputBytes": 67108864
    },
    "useResponsesApiWebSearch": true,
    "alphaSearchCodexPriority": true,
    "alphaSearchModel": "gpt-6-luna",
    "messageApiWebSearchModel": "gpt-6-luna"
  }
  ```

### 访问密钥

- **auth.apiKeyConfigs：** 客户端网关 Key 的配置数组。每个对象包含固定的 `id` 和 `key`，可选 `name`、`enabled`、`expiresAt`、`allowedModels`、`quota`。默认启用、无过期时间、允许调用全部模型、无额度限制。`allowedModels: []` 禁止调用任何模型。模型请求转发前，网关用 `codex/*` 等规则检查映射后的实际 `provider/model`。模型目录可以包含该 Key 无权调用的模型。请求使用 `x-api-key` 或 `Authorization: Bearer`。
- **auth.isolateApiKeyUsage：** PostgreSQL 共享配置强制隔离；即使旧配置或导入的文档写了 `false`，也无法关闭。单机文件模式默认关闭，仍可在 API Keys 页面修改。开启后，每个普通 Key 只能查看自己的用量，网页端隐藏订阅额度页，订阅额度接口对普通 Key 返回 403。修改后刷新网页即可更新显示。Admin 用量查询和各 Key 的金额记账不受影响。

- **auth.adminApiKey：** 管理接口专用的密钥，只能用于 `/admin/*`。若未配置，服务会在启动时自动生成一个随机 key，并回写到 `config.json`。它同样使用 `x-api-key` 或 `Authorization: Bearer` 这两种头，但普通 `auth.apiKeyConfigs` 不能访问 `/admin/*`。

### 模型服务配置

- **providers：** 配置网关连接的模型服务。每个服务的名称会作为请求路径的前缀，例如 `dashscope` 对应 `/dashscope/v1/messages`。支持 `type: "anthropic"`、`type: "openai-compatible"`、`type: "openai-responses"` 和 `type: "google"`。客户端也可以不使用这个路径前缀，而在 `/v1/messages`、`/v1/messages/count_tokens`、`/v1/responses` 和 `/v1/chat/completions` 中使用 `model: "dashscope/model-id"`；网关转发前会移除 `dashscope/` 前缀。

  **协议转换：** `anthropic`、`openai-compatible` 和 `google` provider 的 `/v1/responses` 会通过 Responses Lite → Messages 适配；其中 `openai-compatible` provider 再复用 Messages → Chat 翻译。Codex 客户端（`User-Agent` 以 `codex` 开头）在 `openai-responses` provider 上请求非 `gpt-*` 模型时同样走该适配路径。

  **模型列表：** `GET /v1/models` 会汇总已启用服务的模型，并以 `provider/model-id` 形式返回；Codex UA 的顶层模型列表还会把这些可适配模型合并为 `use_responses_lite` 模型。单个 provider 的原始模型列表仍可使用 `GET /dashscope/v1/models`。

  - `enabled`：可选，若省略则默认为 `true`。
  - `agentsModels`：决定 Codex、Claude Code、DeepSeek 和 OpenCode 的模型列表里显示哪些模型。填写模型服务原本的模型 ID；不填写时自动发现，填写 `[]` 时隐藏该服务的所有模型。无需添加 `my-claude-`、`[1m]` 或网关 provider 前缀。显式名单覆盖 Codex 默认排除规则，但 Codex、Claude 和 DeepSeek 始终排除仅输出图片的模型，显式选择也不会展示。OpenCode 仍可发现仅输出图片的模型；使用显式名单时需加入原始模型 ID，例如在 `codex` 下加入 `gpt-image-2`。该配置不限制模型调用，也不影响桌面端 Dashboard 和网页端使用的普通聚合目录。
    旧 `codexModels` 名单会在启动或保存配置时迁移为 `agentsModels`。若同时存在两个字段，以 `agentsModels` 为准（包括空数组），旧字段会从磁盘配置中移除。
  - `baseUrl`：模型服务的基础地址，不要带具体接口路径。Anthropic provider 不要带 `/v1/messages`；OpenAI 兼容 provider 不要带 `/v1/chat/completions`；OpenAI Responses provider 不要带 `/v1/responses`。Google provider 可使用 `https://generativelanguage.googleapis.com`，或以 `/v1beta`、`/v1`、`/v1alpha` 结尾的基础地址；未指定版本时默认追加 `/v1beta`。
  - `modelsDevProviderId`：可选，通过自定义授权选择 models.dev provider 时写入。此时 `baseUrl` 为 models.dev 提供的 API URL（也可编辑），网关直接追加 `/messages`、`/chat/completions` 或 `/responses`。缓存目录中的模型级协议和 USD 价格元数据在可用时生效；仅当 `baseUrl` 与目录中的 provider API URL 一致时，才应用模型级 API URL 覆盖。显式配置的 `models.<id>.pricing` 优先。对于手动填写的非 Google provider，网关会复用地址末尾已有的 `/v1`，或在接口名之前补上 `/v1`。Google provider 使用原生 `/models/{model}:generateContent` 或 `:streamGenerateContent` 端点。
  - `apiKey`：模型服务的 API Key。普通 provider 需要填写（除非 `apiKeys` 已提供至少一个有效 Key）；使用 `azure-entra`，或通过 OAuth 登录的内置 `codex`、`xai` provider 不需要填写。支持明文 Key 或 `env:VAR_NAME` 引用进程环境变量（格式无效或环境变量未设置/为空时会记录警告并跳过）。
  - 普通 API Key provider 可用 `apiKeys` 按顺序列出多个上游 Key，同样支持 `env:VAR_NAME` 引用。同时配置 `apiKey` 和 `apiKeys` 时，按 `apiKey` 在前、`apiKeys` 依次在后的顺序合并，自动跳过空值并对解析后的重复 Key 去重。Azure Entra 和 OAuth provider 使用各自的访问令牌。遇到可重试上游错误（`429`/`402`、`401`/`403`、`5xx`、响应头超时或网络故障）时，网关会将失效 Key 放入冷却、切换到下一把健康 Key（单次请求最多尝试 3 次），并将活跃会话固定到最近成功的 Key（有效期 5 分钟）。
  - 可选的 `apiKeyStrategy` 默认为 `"failover"`，按配置顺序选择 Key。设为 `"session-balanced"` 会按会话 ID 的哈希把不同会话分配给健康 Key。同一个根会话优先复用同一把 Key，无会话 ID 时按配置顺序选 Key。冷却和重试规则相同。
  - `authType`：可选，控制上游认证方式。普通 provider 支持 `x-api-key`、`x-goog-api-key`、`authorization` 和 `azure-entra`。Google provider 默认 `x-goog-api-key`；Anthropic provider 默认 `x-api-key`；OpenAI 兼容和 OpenAI Responses provider 默认 `authorization`。`authorization` 会发送 `Authorization: Bearer <apiKey>`。未绑定 Azure 目录时，`azure-entra` 使用 Azure Identity 的 `DefaultAzureCredential` 和 `https://cognitiveservices.azure.com/.default` scope 获取并发送 Bearer token，不需要配置 `apiKey`。Azure OpenAI v1 endpoint 可配置为 `{ "type": "openai-compatible", "baseUrl": "https://<resource-name>.openai.azure.com/openai", "authType": "azure-entra" }`。本地可先执行 `az login`，在 Azure 中可使用托管身份，也可设置标准的 `AZURE_TENANT_ID`、`AZURE_CLIENT_ID` 和 `AZURE_CLIENT_SECRET` 环境变量。`oauth2` 仅用于内置 `codex` 和 `xai` provider，分别由 `auth login --provider codex` 和 `auth login --provider xai` 自动配置。
  - **通过 models.dev 添加 Azure**。选择“自定义 Provider → Azure”，填写资源地址，例如 `https://my-resource.openai.azure.com/openai`。预设会设置 `modelsDevProviderId: "azure"`，使用网关所在机器的 Microsoft Entra 身份，令牌作用域为 `https://ai.azure.com/.default`。模型 ID 请填写 Azure 部署名。协议优先使用模型单独配置的类型，其次使用目录标注的协议。部署名无法识别时使用 Provider 默认协议。
  - `accountId`：用于内置 `codex` 和 `xai` provider，记录当前选中的账号。CLI 或桌面端切换账号时自动更新。
  - `accountStrategy`：用于 `providers.github-copilot`、`providers.codex` 和 `providers.xai` 下保存的 OAuth 账号。默认值 `"default"` 使用手动选中的账号。登录后，可在相应 provider 配置中加入 `"accountStrategy": "session-balanced"`。网关优先按根会话 ID 分配账号，其次使用会话亲和 ID。两者都没有时，继续使用手动选中的账号。GitHub Copilot 的启动参数和环境变量令牌仍优先。
  - `accountStrategy` 和 `apiKeyStrategy` 都支持 `"client-key-balanced"`。使用同一个网关 API Key 的不同会话优先走同一个上游 OAuth 账号或 API Key。没有网关 Key 时按会话分配。
  - 上游明确返回额度耗尽时，网关按重置时间或下一次重试时间冷却对应凭据。能确定限额作用于某个模型或档位时，冷却只在该范围内生效。新 OAuth 会话的选号和 API Key 池的选路会跳过冷却中的凭据，已有 OAuth 会话保留绑定。所有候选都在额度冷却时，网关返回带 `Retry-After` 的 `429`。额度冷却默认保存在本地 SQLite。每台网关设置 `COPILOT_API_REDIS_URL` 后，可通过 Redis 共享冷却状态。
  - 会话均衡按 provider、网关 Key ID 和会话 ID 保存账号绑定。默认存入 SQLite，启用 [PostgreSQL 用量存储](cluster.md#migration)后存入 PostgreSQL。重启网关或添加账号后，已有会话继续使用原账号。原账号不可用时，可重新登录该账号或开启新会话。客户端提供根会话 ID 时，用量事件会在 `root_session_id` 中记录它。
  - `pricingCurrency`：可选，显式配置 token 单价的币种，例如 `USD` 或 `CNY`。快捷 provider 默认 DashScope、DeepSeek 为 `CNY`，Codex、xAI、Kimi、OpenCode Go、OpenRouter 为 `USD`。models.dev 目录价格始终按 USD 使用。费用按币种分别汇总，不做汇率换算。
  - `models`：可选，按模型 ID 配置的映射。每个键为请求中的模型名，值支持：
    - `temperature`：可选，当请求未指定时使用的默认温度。
    - `topP`：可选，当请求未指定时使用的默认 `top_p`。
    - `topK`：可选，当请求未指定时使用的默认 `top_k`。
    - `extraBody`：给发往模型服务的请求补充参数；客户端已经传入的同名参数优先。OpenAI 兼容 provider 可用它配置 `enable_thinking`、`preserve_thinking`、`reasoning_effort` 等字段。`thinking_budget` 是 OpenAI 兼容 provider 的特殊覆盖项：配置在 `extraBody` 后，会在 Anthropic `thinking.budget_tokens` 翻译之后强制写入，并覆盖请求派生出的预算值。对于 provider name 为 `dashscope` 或 `baseUrl` 包含 `aliyuncs.com` 的 provider，请求派生的 `thinking_budget`（来自 Anthropic `thinking.budget_tokens`）会转发给上游；其他 OpenAI 兼容 provider 会移除请求派生的 `thinking_budget`，但 `extraBody` 中的 `thinking_budget` 仍然生效。对于 DashScope provider，当 `preserve_thinking` 未在 `extraBody` 或请求体中显式设置时，默认为 `true`。
    - `pricing`：模型的 Token 单价，用于估算费用。币种由 `pricingCurrency` 指定，单位为每 100 万 Token。支持 `input`、`output`、`cachedInput`（隐式缓存读）、`explicitCachedInput`（显式缓存读）和 `cacheCreationInput`。如需按输入 token 总量分档，可用带 `maxInputTokens` 的 `tiers`。分时计费可配置 `offPeak` 声明闲时单价，并用 `peakWindows` 声明忙时时段：每项包含 UTC 当日分钟数 `startMinuteUtc`（含）、`endMinuteUtc`（不含），可选 `weekdays` 为 ISO 星期号（1 表示周一，7 表示周日）。未配置 `peakWindows` 时不使用闲时价格。未配置单价时使用匹配目录的 models.dev 价格。
    - `contextCache`（可选）控制阿里云百炼（DashScope）的显式上下文缓存。provider 名称为 `dashscope` 或 `baseUrl` 包含 `aliyuncs.com` 时默认开启，其他 OpenAI 兼容 provider 默认关闭。开启后，仅当发往上游的模型名包含 `qwen`（不区分大小写）且不含 `/` 时，网关才会添加 `cache_control: { "type": "ephemeral" }`。网关跳过空内容，标记前 2 条 `system` 消息，以及 `user`、`assistant` 和 `tool` 消息中最后 1 条，合计最多标记 3 个内容块。对于选中的消息，网关将字符串 `content` 转为文本块数组，若 `content` 已是数组，则只标记最后一个块。如果模型已支持隐式缓存或上游不接受该字段，可设为 `false`。其他支持该字段的 provider 可设为 `true`。此设置适用于 `/v1/messages` 和 `/v1/chat/completions`。
    - `supportPdf`：可选，覆盖 OpenCode 模型发现和 Messages 到 Chat Completions 转换时的 PDF/document 支持能力。未配置时，识别匹配的 models.dev 模型 `modalities.input` 中的 `pdf`（遵循 `modelsDevProviderId`）、Copilot 实时模型的 `application/pdf` 媒体类型，以及 `codex` provider 的默认支持；其余情况为 `false`。设为 `true` 时发送 file part，设为 `false` 时即使目录支持 PDF 也会转成提示文本。
    - `toolContentSupportType`：可选，配置该模型的 tool result content 支持能力，值为 `array`、`image`、`pdf` 的数组。provider 侧未配置时默认只发送 string tool content。PDF 支持已启用但这里不包含 `pdf` 时，tool result 里的 file part 会被转成 user role 消息。Copilot 主链路同样默认只发送 string tool content，因为部分 Copilot 模型也不支持数组或图片形式的 tool content。
    - `type`：可选，按模型覆盖 provider 的协议类型。支持 `anthropic`、`openai-compatible`、`openai-responses` 和 `google`。设置后，provider 的 `/v1/messages` 路由会使用该模型的 type 替代 provider 级别的 type 进行请求路由、认证头解析和上游端点选择。适用于 OpenCode Go 等上游对不同模型同时支持 OpenAI 兼容和 Anthropic Messages API 的 provider。覆盖 type 时，认证头按覆盖后 type 的默认值解析（Anthropic 默认 `x-api-key`；OpenAI 兼容/Responses 默认 `authorization`）。配置了 `azure-entra` 的 provider 在覆盖 type 时会保留 Entra bearer 凭证，而不会回退到覆盖后 type 的默认值。
    - `contextWindow`：可选，模型合并到 Codex UA 模型列表时声明的上下文窗口 金额上限；例如 `1000000` 表示 1M token 上下文。用户未配置时依次使用发现元数据、models.dev 目录和 `256000`。
    - `maxOutputTokens`：可选，Codex UA 模型列表中声明的最大输出 token 数。用户未配置时依次使用发现元数据、models.dev 的 `limit.output` 和 `32000`。经 Messages 适配的 Responses 请求未传 `max_output_tokens` 或传 null 时，使用此配置、目录上限或 `32000`；Copilot 请求使用模型声明的输出上限。目录匹配优先使用 `modelsDevProviderId`，否则按 provider 名称和官方地址选择。客户端显式传入的值优先。
    - `inputModalities`：可选，Codex 支持的输入类型；模型同时支持文本和图片时配置为 `["text", "image"]`。用户未配置时使用发现元数据或 models.dev 目录。GPT 模型继续使用原生 Codex catalog 或发现元数据。
    - `reasoningEfforts`：可选，Codex 支持的推理档位。配置和发现元数据均未提供时，使用 models.dev 目录，再回退到 `["high", "xhigh", "max", "ultra"]`。已知模型能力时，Provider Responses 请求中的不支持档位会被归一化为支持的档位。
    - `defaultReasoningEffort`：可选，Codex 默认推理档位；未配置时优先取可用的 `max`，否则取第一个支持的档位。合成 Codex 模型始终启用并行工具调用。
    - `reasoningField`：可选，OpenAI-compatible `/v1/messages` 转发 assistant 思考文本时使用的字段，支持 `reasoning` 与 `reasoning_content`，默认 `reasoning_content`。OpenRouter 风格模型设为 `reasoning`。OpenCode Go 中 `release_date` 早于 2026-11-01 的 Hy 模型使用 `reasoning`；`hy4` 等较新模型使用默认的 `reasoning_content`。显式的 `interleaved.field: "reasoning_content"` 元数据优先于按日期判断的回退规则。

### 模型映射与辅助请求

- **modelMappings：** 把客户端发送的模型名替换为另一个模型名或有序回退列表。适用于顶层 `POST /v1/messages`、`POST /v1/messages/count_tokens`、`POST /v1/responses`、`POST /v1/chat/completions`、`POST /v1beta/models/{model}:generateContent`、`POST /v1beta/models/{model}:streamGenerateContent`、`POST /v1/images/generations`、`POST /v1/images/edits`、`POST /v1/videos/generations` 和 `POST /v1/alpha/search` 请求，这些接口共用同一份 `sourceModel -> target` 规则，模型名必须完全匹配。默认映射为 `codex-auto-review -> codex/codex-auto-review` 和 `gpt-reserve -> codex/gpt-reserve`；省略该字段、保留为 `{}` 或配置其他模型时，都会补齐缺少的默认映射。同名项以用户配置为准，启动和保存映射时会将合并结果写回 `config.json`。如需取消某条默认重写，可将其映射到自身，例如 `"gpt-reserve": "gpt-reserve"`。`source` 必须是非空字符串，`target` 可以是单个非空字符串，也可以是非空有序字符串数组（自动去重，仅剩 1 项时会折叠为字符串）。目标可以是普通模型 ID，也可以是 `provider/model` 形式的别名，例如 `dashscope/qwen3.6-plus`；重写发生在 provider alias 解析之前。这些映射不再按接口区分。`GET/POST /admin/config/model-mappings` 管理接口读写的也只有这个字段。

  设置 `"listedModelMappings": ["team-fast"]` 后，如果目标模型可被发现，模型目录就会列出 `team-fast`。也可以在**模型映射**里勾选每条规则的**在模型列表显示**。所有映射别名默认隐藏，包括升级前已有的别名。请求该 ID 时仍按映射转发。目录中已有的同名模型沿用原有显示规则。

  当目标配置为数组时，顶层生成接口（`POST /v1/messages`、`POST /v1/responses`、`POST /v1/chat/completions` 以及 `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent`）会读取该别名可选的 `modelMappingStrategies` 配置。默认策略 `"failover"` 按数组顺序选择候选。`"session-balanced"` 按会话 ID 的哈希把不同会话分配给健康目标，优先使用根会话 ID。无会话 ID 时按数组顺序选择。

  可在桌面端或 Web Console 的高级配置 JSON 中设置，也可直接编辑 `config.json`。两个字段使用同一个模型别名。

  ```json
  {
    "modelMappings": {
      "gpt-5.4": ["codex/gpt-5.4", "dashscope/qwen3.6-plus"]
    },
    "modelMappingStrategies": {
      "gpt-5.4": "session-balanced"
    }
  }
  ```

  两种策略均先按客户端 API Key 的 `allowedModels` 和额度过滤，将健康候选排在冷却候选之前，模型和 Key 切换共用最多 3 次尝试（含首次请求）。有备用模型时，网关会为它保留 1 次尝试。例如主模型连续两把 Key 都失败后，第 3 次会尝试备用模型。若候选在响应开始流式输出前遇到可重试错误（`429`/`402`、`401`/`403`、`5xx`、响应头超时、网络故障或早期 WebSocket 错误），网关会将其放入冷却并切换到下一个健康目标，同时将活跃会话固定到最近成功的目标（有效期 5 分钟）。单目标接口（`POST /v1/messages/count_tokens`、`POST /v1/images/*`、`POST /v1/videos/generations`、`POST /v1/alpha/search`）仅使用数组中的第一个目标，不做跨模型回退。

  **响应头（`X-Upstream-Provider`、`X-Upstream-Model`）：** 顶层 `POST /v1/messages`、`POST /v1/responses`、`POST /v1/chat/completions` 以及 `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` 响应会附带 `X-Upstream-Provider` 和 `X-Upstream-Model`，用于标明实际处理本次请求的上游 provider 与模型（已通过 CORS 暴露；非 ASCII 值会做 URL 编码）。provider 前缀路径（如 `/:provider/v1/*`）以及 `/v1/messages/count_tokens`、`/v1/images/*`、`/v1/videos/*`、`/v1/alpha/search` 不会附加这两个响应头。

  图片请求可映射客户端实际发送的模型，例如：

  ```json
  {
    "modelMappings": {
      "gpt-image-2": "xai/grok-imagine-image-2.0"
    }
  }
  ```

  同一映射作用于图片生成和编辑；需要不同目标时，客户端使用不同模型别名。请求未传模型时仍自动选择 provider。旧 `imageGenerationModel`、`imageEditModel` 字段不再生效，请改用模型映射或显式 provider/model 请求。

- **extraPrompts：** 为指定模型补充提示词，格式为 `model -> prompt`。网关把 Messages 请求转换为 Responses 请求时，会把这段内容加到第一条系统提示词后面。对于 GPT-5.3+ 模型（如 `gpt-5.3-codex`、`gpt-5.4`、`gpt-5.5`），未显式配置时会自动使用内置的 commentary prompt。这段内置提示词会让模型在调用工具或继续思考前，先给用户一条简短的进度说明（commentary）。

- **smallModels：** 为各个模型服务指定一个处理 Codex 会话标题的模型。`codex`、`copilot` 默认使用 `gpt-6-luna`；其他 provider 仅在配置同名键时切换（如 `smallModels.dashscope`）。模型须受对应 provider 支持；设为空字符串可禁用切换。标题提示词须出现在最后两个 input 项之一的 user `input_text` 中。`copilot` 也用于非 token-based 计费账户的 Claude Code 无工具预热；旧 `smallModel` 不再生效。

- **showSingleProviderModelSuffix：** 默认为 `true`，保持聚合模型显示名中的 `(<provider>)` 后缀。设为 `false`（或在桌面端 / Web Console **高级配置 → 模型规则**中关闭**单服务商显示模型后缀**）后，当网关仅有一个有效生效的 provider 时会省略该后缀。有效 provider 在网关级计数，不依赖客户端 `agentsModels` 筛选或 API Key `allowedModels` 过滤，因此各客户端显示名保持一致，也不会因上游模型列表请求失败而跳变。多 provider 网关、模型 ID、路由、模型映射别名、单 provider 专用端点 `/:provider/v1/models` 及 Codex 目录行为均不受影响。

- **claudeAutoModel：** Claude Code 后台自动审核使用的模型，作用于 `/v1/messages` 和 provider 的 Messages 路由。

  网关只处理符合以下全部条件的 security-monitor 请求：没有工具，`stop_sequences` 为 `["</block>"]`，且 system 文本块以 `You are a security monitor for autonomous AI coding agents.` 开头。

  - 显式填写模型名：使用该模型。设为 `""`：禁用替换。
  - 不填写时，顶层 `/v1/messages` 按以下顺序选择：启用了 Codex 时使用 `codex-auto-review`；否则，GitHub Copilot 已启用且运行时已加载 GitHub 和 Copilot token 时，使用 `gpt-6-luna`；两者都不满足时保留原模型。未配置 Copilot 开关时视为启用。
  - 动态默认值不写回配置。顶层请求仍会应用 `modelMappings`；默认将 `codex-auto-review` 转给 `codex/codex-auto-review`，`provider/model` 则转到指定服务。
  - provider 专属路径（例如 `/dashscope/v1/messages`）只使用显式配置的非空值，并保持当前服务，不应用 `modelMappings`；未配置时保留原模型。

- **claudeSafeguardsModel**：客户端在任一 Messages 入口请求服务端工具审核时，可用此项指定审核模型。裸模型 ID 表示 GitHub Copilot。`provider/model` 表示显式指定其他服务商。省略此项时，使用映射及故障转移后实际处理主请求的服务商对应的 `smallModels` 值（GitHub Copilot 使用 `copilot` 键）。小模型 ID 始终属于当前服务商，可以包含厂商命名空间。显式保存空字符串会关闭网关审核。审核关闭或没有可用的小模型作为默认值时，网关返回 `unsupported`。审核模型会收到待审工具调用、权限信息、用户原话和历史证据片段。Anthropic 官方 Messages 端点仍由上游原生审核。

  网关审核模型必须支持 JSON Schema 结构化输出。此要求同样适用于默认使用的 `smallModels` 和故障转移时的备用审核模型。若上游拒绝该格式且没有其他审核模型可用，相关工具调用的审核结果为 `unavailable`。

### 上下文与 Token 计数

- **opencodeModelContextWindow：** OpenCode 模型目录（携带 OpenCode User-Agent 的 `GET /v1/models`）中 `limit.context` 和已有 `limit.input` 的 金额上限，默认 `400000`。两个字段分别在超过上限时截断，较小值保持不变，未提供的 input 上限不会补填。不修改 `limit.output`、上游实际限制或其他客户端的模型目录。正数会向下取整；缺失、无效、零或负数回退到默认值。归一化仅在读取时生效，不回写此配置值。

- **contextManagement：** 控制网关是否主动要求上游压缩上下文，对应 Responses API 的 `context_management` 参数。`messages` 作用于被翻译成 Responses API 的 Anthropic 风格 `/v1/messages` 请求，包括 `openai-responses` provider 的 Messages 路由，默认值为 `true`。`responses` 作用于 native `/v1/responses` 流量，包括 `provider/model` 别名和内置 `codex` provider，默认值为 `false`。只有在确认客户端支持 context management compaction 后，才建议在 Responses API 下启用 `responses`。启用后，请求体会带上 `context_management`，并在后续轮次中仅保留最新的压缩承载内容。代理仅为 `gpt-*` 模型添加 context management 并压缩历史；这两个配置开关对 Grok 等非 GPT 模型不生效。

  **限制：** 对于 GPT-5.6 及以上模型（如 `gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-5.6-luna`），context management 功能同样会被强制禁用，因为开启后会破坏这些模型的 prompt 缓存命中。这些强制覆盖优先于 `contextManagement` 和 `modelResponsesApiCompactThresholds` 配置。

- **modelResponsesApiCompactThresholds：** 按模型覆盖 Responses API 的 `compact_threshold`，仅在代理自动附加 `context_management` 时使用。它的优先级高于 `resolveResponsesCompactThreshold` 基于 `max_prompt_tokens * ratio` 的兜底阈值。默认将 `gpt-5.4` 和 `gpt-5.5` 设为 `217600`（`272000 * 0.8`）。未列出的模型继续使用原有兜底逻辑。

- **claudeTokenMultiplier：** 估算 Claude Token 数时使用的修正倍率，作用于 `/v1/messages/count_tokens` 的本地估算。默认值为 `1.15`。如果你的客户端仍然过晚触发上下文压缩，可以适当调大。这个配置只会在代理本地估算 Claude token 时生效；如果已经配置 `anthropicApiKey` 且 Anthropic token counting 调用成功，则会直接返回 Anthropic 的精确计数，不会使用这个乘数。

- **anthropicApiKey：** 用于把 Claude `/v1/messages/count_tokens` 请求转发到 Anthropic 真实 token counting 端点的 API key，这样会返回精确计数，而不是 GPT tokenizer 估算值。也可通过环境变量 `ANTHROPIC_API_KEY` 设置。若未配置，或上游调用失败，则回退到由 `claudeTokenMultiplier` 控制的本地 GPT tokenizer 估算。

### 协议、推理与连接

- **modelReasoningEfforts：** `/v1/messages` 请求的模型级默认推理强度。仅当请求没有传入 `output_config.effort` 时，该配置才会生效。
  - **优先级：** 请求中的 `output_config.effort` > `modelReasoningEfforts[model]` > 内置默认值（GPT-5.3+ 模型为 `xhigh`，其他模型为 `high`）。
  - **转发字段：** 走 Copilot 原生 Messages API 时，最终值写入 `output_config.effort`；转换为 Responses API 时，最终值写入 `reasoning.effort`。
  - **配置可选值：** `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。

- **noEncryptedOutputModels：** 不支持 Responses 输出加密内容的 Copilot 模型 ID 名单。仅对名单内的模型移除请求 `include` 中的 `output.encrypted_content`；默认 `[]`，省略或留空时所有模型均原样透传该字段。按模型映射后的最终上游模型 ID 精确匹配，HTTP 和 WebSocket 请求均生效。其他 include 项（包括 `reasoning.encrypted_content`）保持不变。仅作用于 GitHub Copilot，不影响内置 `codex` 或第三方 provider。

- **useMessagesApi：** 当为 `true` 时，声明了 Copilot 原生 `/v1/messages` 端点的模型会使用 Messages API。如果所选模型未声明 Messages 端点或关闭了该配置，网关会在模型声明了 Responses 端点时使用 Responses，否则在模型支持时回退到 Chat Completions。设为 `false` 可跳过原生 Messages 路由。默认值为 `true`。

- **`useCopilotChatImageUploads`** 默认为 `false`。在桌面端 **高级配置 → 请求设置** 中打开 **Copilot 图片附件上传** 后，不论请求大小，GitHub Copilot Chat Completions 都会尝试将最近一轮用户消息（最后一条 `assistant` 消息之后的全部 `user` 消息，含并行工具结果中转为 `user` 消息的图片）中受支持的 Base64 图片（单图解码后不超过 15 MiB）上传到 GitHub，成功后以附件链接发送；更早轮次的图片会在后续轮次中复用同账号的缓存附件链接，未命中缓存则保持内联。支持 GitHub.com Copilot 节点（含 OpenCode OAuth 模式）及专用 `.ghe.com` 租户（`uploads.<tenant>.ghe.com`），需使用 GitHub OAuth token（`gho_*`）；旧版 GitHub App token（`ghu_*`）在重新登录前会自动回退内联图片，自定义上游和非 `.ghe.com` 自建企业域名仍使用内联图片。

- **`useCopilotResponsesImageUploads`** 默认为 `false`。在桌面端 **高级配置 → 请求设置** 中打开 **Copilot Responses 图片附件上传** 后，GitHub Copilot Responses 只会上传最近一轮用户消息及其后续工具结果中受支持的 Base64 图片（单图解码后不超过 15 MiB）。已上传的工具图片作为 `user` 消息发送，工具结果保留。更早的图片在后续轮次或 WebSocket 重连时复用缓存链接，未命中缓存则保持内联。与 `useCopilotChatImageUploads` 共用相同的 GitHub OAuth token（`gho_*`）、节点支持、附件缓存与内联回退规则。附件缓存默认存入 SQLite，启用 [PostgreSQL 用量存储](cluster.md#migration)后通过 PostgreSQL 共享。

- **`responsesImageSoftLimit`** 正整数，默认为 `45`。GitHub Copilot Responses 普通请求的输入图片总数达到该值时，网关会在本地拦截，计入历史消息和工具输出中的图片。设为 `52` 时本地最多放行 51 张。以 `compaction_trigger` 结尾的请求除外，上游限制仍然生效。

- **useResponsesApiWebSocket：** 当为 `true` 时，Copilot Responses 请求会对声明了 `ws:/responses` 的模型使用 WebSocket；仅声明 `/responses` 的模型使用 HTTP。内置 `codex` provider 的流式 Responses 请求只要启用了该配置就会使用 WebSocket，非流式 Codex 请求始终使用 HTTP。设为 `false` 后，Copilot 会在所选模型声明了 `/responses` 时使用 HTTP，Codex 的流式 Responses 请求也会改走 HTTP。Copilot 请求以 `compaction_trigger` 结尾、待发送的 WebSocket 消息超过 16 MiB、模型支持 HTTP 且全量请求体不超过 32 MiB 时，可在发送 WebSocket 消息前改走 HTTP。默认值为 `true`。如果代理、VPN 或网络会阻断或干扰 WebSocket 流量，请关闭该配置或切换网络。

- **upstreamTransport：** 网关等待上游响应的时间限制、WebSocket 缓冲区上限以及 zstd 解压大小上限。数值必须为正整数，无效值、零或负数使用上面的默认值。

  | 配置项 | 作用 |
  | --- | --- |
  | `codexCatalogTimeoutMs` | 仅限网关获取 Codex 上游模型目录。超时后使用匹配的缓存或内置目录。建议低于客户端的 5000 毫秒超时，给返回结果留出时间。 |
  | `headersTimeoutMs` | 从建立连接到收到 HTTP 响应头的等待时间，不是整个生成过程的时限。 |
  | `streamInactivityTimeoutMs` | 两次收到数据之间最多等待多久。每收到一个 HTTP 数据块或 WebSocket 消息都会重新计时，持续有数据的长请求不会因此中断。 |
  | `websocketOpenTimeoutMs` | WebSocket 握手等待时间。 |
  | `websocketPoolIdleTimeoutMs` | 已完成请求、可复用的连接最多空闲多久。 |
  | `websocketMaxBufferedBytes` | 待处理 WebSocket 数据的字节数上限。 |
  | `websocketMaxBufferedMessages` | 待处理 WebSocket 消息数上限。 |
  | `zstdMaxOutputBytes` | `Content-Encoding: zstd` 的 `/responses` 请求解压后的最大字节数（默认 `67108864`，即 64 MiB）；超出后返回 HTTP `400`。 |

  缓冲区超过任一上限时，会结束当前请求并关闭该连接，不会丢弃部分消息后继续使用。

  Responses WebSocket 服务端会在连接建立 60 分钟后将其关闭，因此网关在连接池中的连接满 55 分钟后不再复用，下一个请求会建立新连接。

  升级后，`config.json` 中已保存的 `websocketPoolIdleTimeoutMs` 优先生效。旧配置中的 `60000` 可改为 `270000` 毫秒，将空闲超时设为 4 分 30 秒。

### 联网搜索

- **useResponsesApiWebSearch：** 仅适用于 GitHub Copilot。默认值为 `true`，网关会将 Responses API 请求中 `type: "web_search"` 的工具透传给 GitHub Copilot。设为 `false` 时，网关会在转发前移除这些工具。Codex、xAI 和其他服务商不受此开关影响。

- **alphaSearchCodexPriority：** 默认值为 `true`。顶层 alpha-search 请求优先使用 Codex alpha-search 端点，因为它不会消耗 provider 配额。若 Codex 不可用，或该配置设为 `false`，使用非 `codex/model` 的 `provider/model` 别名的请求会调用目标 provider 的 `/v1/responses` 端点，没有 provider 前缀的请求使用 GitHub Copilot Responses web search。内置 `deepseek` provider 的 base URL 为官方 `https://api.deepseek.com`（支持 `/anthropic` 和可选的 `/v1` 后缀）时，改为透传原生 Alpha Search；自定义地址保留现有路由。`/deepseek/v1/alpha/search` 可直接指定 DeepSeek。该适配器会识别当前所有 Codex search command；不受支持的 `image_query` 和 `screenshot` 会返回成功且明确要求不要重试的 tool output。

- **alphaSearchModel：** Messages-backed 的 Responses Lite 模型不能直接执行 web search 时使用的搜索模型，默认值为 `gpt-6-luna`。可以配置普通 Copilot 模型、`openai-responses` 类型的 `provider/model`，或使用官方 base URL 和原生 Alpha Search 的 `deepseek/model`；设为空字符串可禁用，此时这类模型的 alpha-search 请求会返回参数错误。

- **messageApiWebSearchModel：** 顶层 Copilot `/v1/messages` 请求只包含服务端 `web_search` 工具时使用的全局模型，默认值为 `gpt-6-luna`。如果该值是 `provider/model` 别名，请求会进入对应 provider 的 Messages API 路径，并在转发前移除 provider 前缀。对于 Copilot GPT 模型，web search 会通过 `/responses` 执行。混合 `web_search` 与自定义工具的场景暂不支持，服务端会移除 server-side `web_search`。

### 用量历史

- **tokenUsageRetentionDays：** 用量历史保留多少天。不填写时一直保留。设为正整数后，网关会在启动时以及之后每天删除早于该天数的记录。零、负数和非整数会被忽略，不会删除任何记录。

- **requestTrace** 默认 {"mode":"all","retentionDays":7}。errors 仅记录失败、取消和重试，off 关闭记录。 在「用量」中点击事件或打开「请求记录」，可按完整 Trace ID 查找请求并导出脱敏 JSON。链路只记录路由、账号指纹、耗时和错误分类，不保存提示词、回答或原始错误。 保留天数必须是正整数。启动时和之后每天清理，独立于用量记录。已有 PostgreSQL 集群需重新运行 `bun scripts/cluster-postgres/migrate.ts`，并授予网关账号对 `copilot_usage.request_traces` 的 SELECT、INSERT、DELETE 权限。

### 模型列表与服务管理

**Codex 目录响应** 对低于 `0.166.0` 或无法识别版本的客户端应用 1 MiB JSON 上限，此时优先保留显式选择的模型。候选超过 20 个时，未配置 `agentsModels` 的来源应用默认排除名单。使用 `x-full-model-catalog: true` 导出完整目录时，跳过大小和默认排除限制，并遵守启停状态、显式名单及仅输出图片模型的过滤规则。

**Provider 管理：** 桌面端“高级配置”前的“Provider 管理”标签页可启停已配置的 provider、编辑“Coding Agent 展示模型”名单，服务停止时也可使用；授权页也保留管理入口。CLI 命令为 `copilot-api provider enable <name>` 和 `copilot-api provider disable <name>`，支持 `--api-home`。`enabled` 控制所有客户端的 Provider 路由，`agentsModels` 按上述图片模型规则筛选 Codex、Claude Code、DeepSeek 和 OpenCode 的发现列表。停用保留凭据和模型配置；Copilot 继续使用独立授权方式。

**添加自定义模型：** 在桌面端或 Web 控制台的 Provider 管理页面，打开“模型与策略”并选择“添加自定义模型”。DashScope、DeepSeek、Kimi、OpenRouter、xAI 及绑定 models.dev 的自定义 Provider 可填写不带网关前缀的上游模型 ID，并至少设置一项模型参数。支持自定义定价时也可选填价格。点击“添加到草稿”，再点击顶部“保存”。无需等待 models.dev 收录，只有已填写的字段会覆盖现有设置。若使用指定模型模式，还需勾选新模型才能向编程助手展示。

在 **Provider 管理 → 自定义模型** 中可编辑或移除本地模型设置，只有价格覆盖的条目不在此列。编辑时可清空单项覆盖，已有 `extraBody` 内容不会回显，新键按顶层合并。移除会一并删除本地自定义价格，不影响上游模型。确认勾选状态后，点击顶部“保存”生效。

![Provider 管理界面](../../screenshots/provider-management.png)

手动修改文件后，请重启服务，或调用 `/admin/config/reload` 使配置生效。桌面端使用“保存并应用”时会自动刷新，服务停止时保存则在下次启动生效。

内置 GitHub Copilot 也支持统一管理：`providers["github-copilot"]` 支持 `enabled`、`agentsModels` 和 `accountStrategy`，沿用内置的 URL 和认证方式。旧配置没有这一项时默认启用，继续使用已有 GitHub 登录凭据。使用 `copilot-api provider disable github-copilot` / `copilot-api provider enable github-copilot`，或在 Providers 页面切换后保存并重启网关。禁用会跳过 Copilot 初始化，从所有客户端的模型列表移除其模型并拒绝 Copilot 请求，其他启用的 provider 可继续使用。


### Codex 多 Agent 兼容性

`codexMultiAgentV1` 默认 `false`：合成的 Codex 模型声明 `multi_agent_version: "v2"`。设为 `true` 后声明 `"v1"`，同时将上游模型及其别名中的 V2 声明改为 V1。上游原有的 V1 或未启用能力保持不变。只有布尔值 `true` 启用 V1，缺失或非法值均回退为 V2。

V1 使用明文任务和消息参数，可改善不支持加密多 Agent 消息的上游兼容性。此开关不会删除请求中的加密内容。可在桌面端 **高级配置 → 请求设置 → Codex 多 Agent V1** 中开启，或编辑 `config.json` 后重启网关。

应用网关配置后，刷新远程模型目录（如果使用本地 `model_catalog.json`，请重新生成），然后**新建 Codex 会话**。Codex 一旦确定会话的多 Agent 版本，后续刷新目录不会切换该版本。恢复旧会话时优先使用历史中记录的版本。此开关不会转换已有加密历史，也不能修复旧会话中已经保存的加密参数。

Codex CLI 显式 feature 配置可能优先于已记录的会话版本和模型目录元数据。

在 V1 中，如果主 Agent 和子 Agent 使用不同模型，建议将以下内容添加到 `AGENTS.md`，避免[恢复已关闭的子 Agent 时模型发生变化](https://github.com/openai/codex/issues/36433)。

```markdown
# Subagent Model Preservation

- Keep completed subagents open if follow-up work is expected.
- Use `send_input` to continue work with existing subagents.
- Avoid `resume_agent` for closed subagents, as it may silently inherit the parent agent's model and reasoning effort.
- If a subagent has been closed, use `spawn_agent` with its original model and reasoning effort explicitly specified.
- Close subagents when no further work is expected.
```

### 桌面端配置编辑器

打开**高级配置**，可以通过分组表单或完整 JSON 编辑 `config.json`。两种模式共用一份草稿，切换主标签页时保留未保存的修改。页面显示的实际文件路径遵循当前 `--api-home` / `COPILOT_API_HOME` 设置。

- **恢复默认值**会删除与当前默认值不同的显式覆盖。已经等于默认值的显式配置显示为**默认值**，没有单独的重置入口，**本组恢复默认**也会保留该键。本组恢复默认会保留密钥，密钥需要单独明确移除。数字框清空表示继承默认值；若已保存的值本身就是该默认值，则继续保留显式键。空字符串仍遵循各字段已有的禁用或默认路由语义，自定义 Claude 自动模型清空表示禁用该替换。
- JSON 默认脱敏且只读，开启**显示敏感值并编辑**后才能完整编辑；变更预览也会隐藏密钥。
- 保存时校验已知字段、保留扩展字段，并检查文件是否被外部修改。没有未保存更改时，返回此页面会读取最新文件。发生冲突后可选择**加载最新并保留草稿**，独立修改会合并，同一字段被双方修改时需要明确选择草稿值或磁盘值后再保存；也可选择**重新加载并放弃更改**。
- 服务本身能归一化处理、且本次未修改的旧值（如空 API Key 条目、无效上下文上限）只显示提示，不阻止修改其他字段；新输入的无效值仍会拦截。保存会将整个 JSON 文件统一为两个空格缩进，并在末尾补一个换行。
- 服务运行时，**保存并应用**会刷新配置；刷新失败与保存成功分别显示，可通过**重试应用**再次刷新。服务停止时仍可保存，下次启动生效。
- 服务商在 Providers 页管理，客户端密钥在旁边独立的 API Keys 页管理。桌面端和 Web Console 支持每页 20、50 或 100 个 Key，以及不区分大小写的名称搜索；仅刷新当前页的用量，分页列表只返回掩码预览；编辑和复制操作按需读取单个完整密钥。运行环境、代理、外观等桌面设置继续保存在 `desktop-config.json`。

![桌面端配置编辑器](../../screenshots/desktop-config-editor.png)

## Google Gemini 上游

通过 `copilot-api auth login --provider custom`（从 models.dev 选择 Google，或手动选择 `type: google`）、桌面端自定义 provider 表单，或 `config.json` 配置 Google API Key：

```json
{
  "providers": {
    "google": {
      "type": "google",
      "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
      "apiKey": "YOUR_GEMINI_API_KEY"
    }
  }
}
```

向 `/google/v1/messages` 发送 Anthropic Messages 请求，使用 `model: "gemini-4-neon"`；也可以向 `/v1/messages` 发送 `model: "google/gemini-4-neon"`。网关会转换文本、system、base64 图片/PDF、工具调用及结果、结构化输出、采样参数和 thinking 设置。普通响应和 SSE 都返回 Anthropic Messages 格式。Google 原生模型列表会转换为网关的模型发现格式，`/v1/responses` 也可复用现有 Messages 适配。Google provider 不提供 `/v1/chat/completions`；`count_tokens` 继续使用本地估算。

Google 思考签名保存在 Anthropic thinking block 的不透明 `signature` 中，包括关联文本或工具调用的仅签名 block。客户端在后续工具结果请求中需要保留这些 assistant 历史 block。用量统计包含缓存读取输入和思考输出 token。Anthropic `cache_control` 不会发往 Google；Gemini 4 Neon 仅支持隐式缓存。对于支持显式缓存的模型，可通过 `models.<id>.extraBody.cachedContent` 指定已有缓存。Google 特有默认参数可放入 `extraBody.generationConfig`，请求转换得到的同名字段优先。

示例使用 [`gemini-4-neon`](https://aistudio.google.com/docs/models/gemini-4-neon)，其思考设置使用 `thinkingLevel: LOW / MEDIUM / HIGH`，不发送 `MINIMAL` 或原生 `thinkingBudget`。后续 Gemini 主版本、次版本沿用相同的等级转换；未识别的模型 ID 保留上游思考默认行为。

即使 Responses 客户端只传 `reasoning.effort`（适配为 `output_config.effort`），思考参数转换也会生效。优先级为显式 `thinking: disabled`、显式 Anthropic `thinking.budget_tokens`、effort。`disabled` 会隐藏思考摘要并选择 `LOW`，不会真正关闭模型推理。effort 的 `low`/`medium` 分别映射到 `LOW`/`MEDIUM`，`high`/`xhigh`/`max` 映射到 `HIGH`。

Anthropic 预算换算是网关策略：不超过 2,048 token 的预算映射到 `LOW`，不超过 8,192 映射到 `MEDIUM`，更高预算映射到 `HIGH`；`-1` 保留上游动态默认行为。这些等级不保证实际 token 数。参见 [Google 思考控制文档](https://ai.google.dev/gemini-api/docs/generate-content/thinking)。

多模态工具结果使用稳定、唯一的 `inlineData.displayName`，以及 function response 中与之匹配的 `$ref`。参见 [Google 多模态函数响应](https://ai.google.dev/gemini-api/docs/generate-content/function-calling#multimodal)。


### 网关 Key 权限与额度

```json
{
  "auth": {
    "apiKeyConfigs": [
      {
        "id": "key_claude_code",
        "key": "sk-example",
        "name": "Claude Code",
        "enabled": true,
        "allowedModels": ["codex/*"],
        "quota": { "period": "month", "amount": 10 },
        "rateLimit": { "rpm": 60, "tpm": 100000, "maxConcurrency": 5 }
      }
    ]
  }
}
```

- 旧 `auth.apiKeys` 仅在新字段不存在时迁移一次，原字段留在 JSON 中；新字段存在后旧值完全不参与鉴权、CLI 或 Desktop 管理。清空新字段不会再次导入旧 Key。
- `id` 用于关联历史用量与额度，改名和轮换 `key` 时保持不变。CLI 和 Desktop 自动创建 ID。过期时间使用 ISO 日期字符串。
- 额度周期支持 `day`、`month` 和 `lifetime`；日/月周期按网关本地时区计算，界面显示下次重置时间。额度币种 `currency` 默认为 `USD`，同时内置支持 `CNY`、`EUR`、`JPY` 以及顶层 `exchangeRates` 中配置的任意自定义 3 位 ISO 币种（单位为每 1 USD 折合数，允许范围 `0.01`–`100000`；内置默认 `CNY: 6.7`、`EUR: 0.92`、`JPY: 150`），涵盖文本、原生 Alpha Search、图片和视频完成结果。`exchangeRates` 同步作用于 API Key 限额、Provider 定价和 OpenCode 模型目录；修改汇率仅影响后续请求与当前额度换算，不会回写历史 SQLite 记录。文本请求中，仅 OpenRouter 和 xAI 优先采用上游费用（含零费用），缺失时按本地价格估算。GitHub Copilot 按 AIU 换算。OpenCode Go 等其他服务商忽略上游 `cost`，按配置或模型目录估算。金额受限的 Key 不能调用既无价格、也无已支持费用回报方式的模型。视频结果需使用创建任务的 Key 查询，重复查询不重复扣款。
- 可选 `rateLimit` 为单个 API Key 提供速率限制（默认使用内存，作用于推理类 `POST` 接口，排除 `count_tokens` 与只读 `GET` 接口，不依赖 SQLite）：支持 `rpm`（60 秒滑动窗口请求数）、`tpm`（60 秒滑动窗口总 Token 数，按实际用量结算）和 `maxConcurrency`（最大并发在途请求数，SSE 流式请求在流结束或断连后释放）。超限时返回 `429`，并附带 `Retry-After`、`X-RateLimit-Source: gateway` 及 `X-RateLimit-*` 响应头。
- 使用[原生集群版](docker.md#集群版本)时，各节点可设置相同的 `COPILOT_API_REDIS_URL`（`redis://` 或 `rediss://`），使用同一个私有 Redis 数据库，并保持各实例的 Client API Key ID 和限流规则一致。请使用本部署独享的数据库、`noeviction` 淘汰策略，并预留足够内存。不设置时继续使用进程内存，Node/Electron 默认方式不变。更换后端需要重启，已有计数不会迁移。
- 就限流而言，仅共享 60 秒 RPM/TPM 窗口和并发租约，不共享消费预算、SQLite 历史、认证或 WebSocket 连接。Redis 不可用时，配置了限流的请求返回 503，不会降级放行；续约失败会取消进行中的请求，进程崩溃后的租约在 60 秒内过期。限流不是精确计费：Redis 中断期间上报的用量可能无法记入限流窗口。通过 Docker 部署 Redis 时，将宿主机数据目录挂载到 `/data`，使用 `redis-server --appendonly yes --appendfsync everysec --save ""` 启用 AOF 持久化，限制为私网连接并启用认证；未持久化的数据在 Redis 重启后会丢失。
- 请求结束后按实际用量立即累计，后续请求读取最新额度；额度耗尽返回 `429`。已放行的并发或长请求仍会结算，因此属于软额度。
- 用量明细沿用 SQLite，额度累计每 5 秒保存，正常退出时再保存一次。重启补算已落库但尚未汇总的明细；清理历史明细不恢复额度。
- 未开启用量隔离时，普通 Key 的 `/token-usage` 返回全部用量，包含未归属历史。开启 `auth.isolateApiKeyUsage: true` 后仅返回自己的记录，且不能查询订阅额度。Admin Key 可通过 `/admin/token-usage` 查询全部，或用 `api_key_id` 筛选；`__unattributed__` 对应旧历史和未认证请求。旧历史不会被强行分摊给某个 Key。
