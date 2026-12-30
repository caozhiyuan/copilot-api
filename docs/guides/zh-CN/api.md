# API 与认证

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/api.md)

<a id="api-authentication"></a>

## API 认证

- **受保护的普通路由：** 当 `auth.apiKeyConfigs` 非空时，普通路由需要认证。`/`、`/health` 和 `/console` 下的静态页面与资源（GET、HEAD）可公开访问。只读用量页仍按网关配置使用普通 API Key 请求 `/token-usage` 和 `/usage` 系列接口。非回环监听要求启动时有非空的 Key 配置，运行期间清空 Key 后仍会拒绝请求。
- **Admin 路由：** 所有 `/admin/*` 路由都要求 `auth.adminApiKey`。如果缺失，服务会在启动时自动生成并在开始提供服务前写回 `config.json`。
- **允许的认证头：**
  - `x-api-key: <your_key>`
  - `x-goog-api-key: <your_key>`
  - `Authorization: Bearer <your_key>`
- **CORS 预检：** `OPTIONS` 请求始终允许。
- **未配置普通 key 时：** 普通路由仍可直接访问；但这条规则不适用于 `/admin/*`，后者只接受 `auth.adminApiKey`。

普通受保护路由的示例请求：

```sh
curl http://localhost:4141/v1/models \
  -H "x-api-key: your_api_key"
```

Admin 路由的示例请求：

```sh
curl http://localhost:4141/admin/config/model-mappings \
  -H "x-api-key: your_admin_api_key"
```

<a id="api-endpoints"></a>

## API 端点

服务端提供多个 OpenAI / Anthropic 兼容端点。请求会根据所选模型和 `provider/model` 别名路由到 GitHub Copilot、内置 `codex` provider 或已配置的 provider。支持 provider 级路径的端点使用 `/:provider/v1/...` 形式；视频端点仅提供顶层路由。

### OpenAI 兼容端点

这些端点模拟 OpenAI API 结构。

| 端点                        | 方法 | 说明                                                                                                     |
| --------------------------- | ---- | -------------------------------------------------------------------------------------------------------- |
| `POST /v1/responses`        | `POST` | 使用 OpenAI Responses API 格式生成模型响应。支持 `Content-Encoding: zstd` 请求体和 `openai-responses` provider 的 `provider/model` 别名。zstd 请求解压仅作用于 Responses 路由，包括 provider-scoped 别名路由。对于通过 GitHub Copilot Responses API 调用的模型，输入图片（包括消息和工具输出中的图片）达到 `responsesImageSoftLimit` 阈值（默认 45 张）的请求不会发往上游，而是返回 `context_length_exceeded`（流式请求为 `response.failed`，非流式请求为 HTTP `400`），以 `compaction_trigger` 结尾的请求除外。部分 Copilot 模型会拒绝图片总数（包括之前各轮）超过 50 张的请求，这样 Codex 等客户端会先进行压缩。 |
| `POST /v1/chat/completions` | `POST` | 为给定聊天对话创建模型响应。支持 `openai-compatible` provider 的 `provider/model` 别名；目标 provider 已配置时可在没有 Copilot 的情况下使用。 |
| `GET /v1/models`            | `GET` | 列出 Copilot 模型以及已启用 provider 的 `provider/model-id` 模型。发送 `x-codex-client: codex` 可获取合并后的 Codex 格式目录，其中不含仅输出图片的模型和决策模型。该请求头优先于 `User-Agent`，网关不会将其转发给上游。未指定此标识时，网关仍识别以 `codex`（包括 `codex-copilot-remote/`）或 `copilot-remote/`（旧版）开头的 `User-Agent`。 |
| `POST /v1/embeddings`       | `POST` | 创建表示输入文本的向量嵌入。                                                                             |
| `POST /v1/decisions`        | `POST` | 统一 OpenAI Decisions 风格的决策模型接口（兼容 `/decisions`），支持 `predicate`、`choice`、`score` 结构化概率评估（仅非流式）。声明 `/v1/decisions` 的模型（如 `gpt-6-luna-decisions`）直接透传，声明 `/v1/systemone` 的模型（如 `microsoft-decision-1-1`）由网关自动双向适配；System One 路径不支持图片输入。用量记入 `endpoint: "decisions"`。 |

### 模型发现来源

`GET /models`、`GET /v1/models` 和 `GET /:provider/v1/models` 从 models.dev 缓存读取 `xai`、`openrouter`、`deepseek`、`kimi`、`dashscope`、`opencode-go` 的模型，不查询这些 provider 的远程模型接口。Kimi 默认使用 `kimi-code-plan-cn`，DashScope 默认使用 `alibaba-cn`；其他官方地址匹配对应目录，显式 `modelsDevProviderId` 优先。

目录中缺失的聊天模型不补入内置聊天模型列表。provider 级接口没有有效缓存模型时返回 `503`（`service_unavailable`），顶层列表跳过空目录。模型能力、窗口和 USD 价格来自目录，显式模型配置优先。

普通 OpenAI 格式的聚合目录 `GET /models`、`GET /v1/models` 和 `GET /admin/models` 默认包含可用 provider 的 GitHub Copilot、Codex 和 xAI 内置图片模型以及 GitHub Copilot 决策模型（如 `gpt-6-luna-decisions`、`microsoft-decision-1-1`），不受 `agentsModels` 限制。桌面端 Dashboard 的 Available Models 和网页端 Models 标签页直接使用普通模型接口，无需额外查询参数。

Claude、Codex 和 DeepSeek 客户端目录始终排除仅输出图片的模型，即使 `agentsModels` 显式选择了这些模型也不会展示；同时 Claude、Codex、DeepSeek 和 OpenCode 客户端目录均排除决策模型。支持图片输入或同时输出文字和图片的聊天模型仍按常规模型筛选规则展示。OpenCode 在 provider 可用且 `agentsModels` 允许时仍会展示仅输出图片的模型；使用显式名单时，需要包含上游原始图片模型 ID，例如在 `codex` 下加入 `gpt-image-2`。

所有 models.dev 模型列表过滤已弃用及 `release_date` 早于 `2026-05-01` 的模型，显式展示名单也遵循此规则；没有有效日期的模型保留。

Codex model catalog、Copilot 模型缓存和其他自定义 provider 的远程发现保持原有行为。

<a id="codex-后端端点"></a>

### 图片与搜索接口

顶层图片路由先应用 model mapping。仅省略、空白模型或裸 `gpt-image-2` 会按 **Codex → GitHub Copilot → xAI** 选择首个可用 provider 的默认图片模型。可用性依据 provider 启用状态及凭据判断，不查询模型目录；没有可用 provider 时返回 `404`。

显式 `provider/model` 别名固定目标 provider，保留上游模型名，包括内置目录中未列出的型号；目标不可用时返回对应错误，不会切换到其他 provider。其他裸模型名保持原样发往 Codex，不会按型号名自动指定 GitHub Copilot 或 xAI；这两类目标通过 provider 别名、model mapping 或 provider 作用域路径指定。provider 作用域路径保留传入模型；内置 provider 的作用域路径仅在模型省略或空白时补充默认型号，并移除与路径匹配的 `provider/` 前缀。自定义 provider 接收原生 Images JSON 或 multipart 请求。使用最终上游模型记账。

JSON 图片请求必须为 UTF-8 编码的对象。顶层和 provider 作用域路由遇到无效 JSON 时统一返回 `400`（`invalid_request_error`），不再兜底转发给 Codex。大请求仍保持流式处理，上传过程中发现错误时中止转发。multipart 图片编辑继续支持。

路由到 Codex 的图片请求要求已有可用的 Codex 登录态；其他图片路由使用对应 provider 的凭据。alpha-search 可以使用 Codex 后端、官方 DeepSeek base URL 对应的原生 Alpha Search，或 Responses web-search 适配器。

| 端点                                                       | 方法 | 说明                                                                                                 |
| ---------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------- |
| `POST /v1/alpha/search`            | `POST` | 将 alpha-search 请求路由到 Codex 后端或原生 DeepSeek，或在本地及通过 Responses web search 处理支持的命令。 |
| `POST /v1/images/generations` | `POST` | 按 model mapping 或 provider 别名路由 JSON 图片生成请求。请求未携带 `Content-Type` 时默认补充 `application/json`。仅省略、空白或裸 `gpt-image-2` 自动选择 provider，其他型号保留并交给上游校验。 |
| `POST /v1/images/edits` | `POST` | 接受 JSON 图片引用或 `multipart/form-data` 上传。JSON 保持现有行为，支持 `images: [{ image_url }]`、`images: [{ file_id }]` 和可选的 `mask` 引用。multipart 支持 `image`、`image[]`、重复图片字段及可选 `mask`，并保留图片出现顺序；文件先流式落盘，发往 Codex、GitHub Copilot 或 xAI 时再转换为 base64 data URL 和 JSON。支持 model mapping 与 `provider/model` 别名。`/codex/v1/images/edits`、`/github-copilot/v1/images/edits` 和 `/xai/v1/images/edits` 同样接受 multipart；其他 provider 作用域的 multipart 编辑也会先暂存到磁盘，再以 multipart 转发，并按 `model` 记录用量。 |

在两个图片端点中使用 `model: "github-copilot/gpt-image-2.5-flare"`，或将 model mapping 指向这个别名，可在 GitHub Copilot 可用时选择该 provider。网关移除模型名中的 `github-copilot/` 前缀，转发 OpenAI 兼容的图片参数、JSON 图片引用和响应，支持流式事件；multipart 编辑会转换为相同的 JSON 格式。`/github-copilot/v1/images/generations` 和 `/github-copilot/v1/images/edits` 接受原始模型 ID，并固定使用 Copilot；禁用时返回 `403`，缺少 GitHub 登录态时返回 `401`。上游请求使用当前 GitHub 登录令牌及已有设备 ID。内置图片目录会补入该模型，不依赖 Copilot 的 models 接口。token 用量读取标准 OpenAI 兼容的 `usage` 字段；仅费用从 `copilot_usage.total_nano_aiu` 读取，并按现有 Copilot AIU 汇率计算。

multipart 上传总大小上限为 128 MiB，单文件上限为 64 MiB，最多 16 个文件；超限返回 `413`，格式错误返回 `400`。详细日志只记录 `model`、`prompt`、`size`、`quality` 和 `n` 字段，单个字段超过 8192 字符时截断。转换为 JSON 后，以及失败或取消时，都会清理临时文件。base64 图片数据约增大三分之一，生成的 JSON 会在转发前缓存在内存中。xAI 仍最多接受 5 张图片，不支持 mask、file_id 和流式输出。

图片模型解析为 `xai/model` 时，通用路由会把 OpenAI 图片参数转换为 xAI Imagine API 格式：`size` 映射为 `aspect_ratio` 和 `resolution`；`grok-imagine-image-2.0` 的 `high`、`hd` 质量映射为 `medium`，其他型号省略 `quality`。xAI 最多接受 5 张图片，不支持 mask、file_id 和流式输出。OAuth 使用订阅 base URL，API key 使用 provider 配置的 base URL。

xAI 默认请求 `b64_json`；上游仅返回 URL 时，从 xAI 输出 CDN 下载图片并补充 base64，下载上限 32 MiB，失败返回 `502`。显式设置 `response_format: "url"` 时不下载。provider 作用域的 xAI JSON 保持原生行为，multipart 编辑使用 xAI 转换。

对于路由到 Codex 后端的请求，网关会使用当前 Codex 登录态覆盖客户端的 authorization 和 account header，并保留兼容的请求元数据。基于 Responses 的 alpha-search 则遵循所选 Copilot 或 provider 的路由。

原生 Alpha Search 请求会在 Token usage 中以 `endpoint: "alpha_search"` 记录实际 provider、会话和耗时，模型名追加 `_search` 后缀（如 `deepseek-flash_search`），与普通模型分开汇总，token 数为 0。现有会话请求头优先；缺少时依次使用 `x-codex-turn-metadata.session_id`、`thread_id`、请求 `id`。Codex 原生搜索费用记为 0 美元。官方 DeepSeek Alpha Search 按 [Search/Fetch 官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)计算，默认每千次操作 5 元人民币，provider 配置为 USD 时每千次 0.75 美元；响应提供成功操作计数时优先使用该计数，否则按提交的 search/open/find 命令及返回结果估算，费用来源标记为 `estimate`。缺少上游计数时无法准确扣除批量请求中的部分失败操作。HTTP 失败和空搜索结果费用为 0。二次转发到 Responses 的请求保留现有 Responses 用量记录，不额外增加 Alpha Search 记录。

### xAI 视频端点

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/v1/videos/generations` | `POST` | 提交 xAI 原生异步视频生成请求。`model` 使用 `xai/grok-imagine-video-1.5`，或映射到该模型的 model mapping 名称，返回上游 `request_id`。 |
| `/v1/videos/{request_id}` | `GET` | 查询任务状态和视频 URL，使用与提交时相同的 xAI 账号及上游地址。 |

两个端点也支持省略 `/v1`，沿用普通网关鉴权，使用已启用 `xai` provider 的 API key 或 OAuth 凭据。`model` 没有默认值，缺失或不支持的模型返回 `400`，provider 不可用返回 `404`。其余原生生成字段交由上游校验，图片和参考素材输入会原样转发。上游响应体、状态码及元数据保持不变。

提交生成请求：

```sh
curl http://localhost:4141/v1/videos/generations \
  -H 'Authorization: Bearer your_gateway_key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"xai/grok-imagine-video-1.5","prompt":"A paper boat on a lake","duration":5}'
```

响应包含上游 `request_id`，使用该 ID 轮询结果：

```sh
curl http://localhost:4141/v1/videos/YOUR_REQUEST_ID \
  -H 'Authorization: Bearer your_gateway_key'
```

xAI 接受任务后，提交接口立即返回。通过网关 API Key 提交的任务会保存任务 ID，网关在后台结算上游返回的费用，重启后继续查询待结算任务。结算期间需保持同一 xAI 账号和上游地址。客户端处理 `pending`、`done`、`failed` 等原生状态，并直接访问返回的临时 `video.url`。详见 [xAI 视频文档](https://docs.x.ai/developers/model-capabilities/video/generation)。

### Anthropic 兼容端点

这些端点设计为兼容 Anthropic Messages API。

| 端点                                                          | 方法 | 说明                                                                                                 |
| ------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------- |
| `POST /v1/messages`                                           | `POST` | 为给定对话创建模型响应。支持已配置 provider 的 `provider/model` 别名，包括通过 `openai-compatible` 和 Google Gemini 原生协议（`google`）provider 做翻译。 |
| `POST /v1/messages/count_tokens`                              | `POST` | 计算一组消息的 token 数。支持已配置 provider 的 `provider/model` 别名。                          |

Token 计数回退到本地估算时，不会把图片的 URL 或 Base64 当作文本计数：`low` 细节的基础估值为每张 85 tokens，`high`、`auto` 或未指定细节为每张 765 tokens，之后应用已配置的模型倍率。实际用量取决于上游模型和图片尺寸，以响应中的 usage 为准。

### Google Gemini 兼容端点

这些端点提供面向 Gemini 4+ / GenAI 客户端的 REST 兼容接口。目标为已配置的 `type: "google"` provider（含模型级 `type: "google"` 覆盖）时原生透传；其余 GitHub Copilot 与第三方 provider 模型通过 Messages API 枢纽双向转换，并保留 `thoughtSignature` 往返透传。用量记录在 `generate_content` 端点下。

Gemini 请求使用小驼峰协议字段，例如 `generationConfig` 和 `inlineData`。

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `GET /v1beta/models` | `GET` | 以 Google `models/<id>` 格式列出可用网关模型。支持多个思考档位的模型只列出 `-high` 等变体，用变体 ID 调用时会选择原模型的对应档位。 |
| `POST /v1beta/models/<model>:generateContent` | `POST` | 生成非流式 Gemini 响应。支持 `provider/model` 别名与模型映射。 |
| `POST /v1beta/models/<model>:streamGenerateContent` | `POST` | 生成流式 Gemini 响应，支持 SSE（`?alt=sse`）或 JSON 数组格式。 |
| `POST /v1beta:<action>` | `POST` | 以 `{}` 应答 Antigravity / GenAI 遥测请求。 |

Gemini 目录遵循各 provider 的 `agentsModels` 设置，可为入选且支持图片输入的模型生成 `my-gemini-` 别名。PDF 支持取决于模型和上游接口。推理时，网关会将别名还原为原模型，并应用 ID 中选定的思考档位。

### 使用量监控端点

用于监控 Copilot 用量与额度的新端点。

| 端点           | 方法 | 说明                                              |
| -------------- | ---- | ------------------------------------------------- |
| `GET /usage`   | `GET` | 获取详细的 Copilot 使用统计与额度信息。          |
| `GET /usage/github-copilot` | `GET` | 获取统一格式的 Premium、Chat 和 Completions 订阅额度。 |
| `GET /usage/codex` | `GET` | 获取当前 Codex 订阅的额度窗口、Credits 和 Business 成员额度上限。 |
| `GET /usage/xai` | `GET` | 获取当前 xAI 订阅的 Grok Build 额度和预付余额。 |
| `GET /usage/opencode-go` | `GET` | 获取 OpenCode Go 滚动 5 小时、每周及每月的用量百分比与重置时间。 |

Desktop 使用 Admin Key 请求对应的 `/admin/usage` 接口。开启普通 Key 用量隔离后，桌面仍可查看订阅额度。

OpenCode Go 使用已配置的 provider API key 和 base URL 查询 `GET /v1/usage`；旧地址 `https://opencode.ai/zen/go` 沿用现有规范化逻辑，转为 `https://opencode.ai/inference/go`。不会根据百分比推算金额上限或套餐等级。工作区没有 Go 额度时，与其他不可用订阅一致返回 404。

订阅接口使用服务端已启用的提供商和当前选中的账号，返回统一的 `provider`、`planType`、`windows`、`credits` 和额度限制状态，`resetAt` 使用 Unix 秒时间戳，Copilot 的日历重置日期使用 `resetDate`，额度窗口可通过 `unlimited` 表示无限制。订阅不可用时返回 404，上游或凭据查询失败时返回 502。桌面端和网页的订阅额度标签页分别查询这些接口，上游凭据保留在服务端。

### Token 用量历史接口

这些接口查询网关保存的请求用量、费用和性能数据，与上面的订阅额度接口分开。

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/token-usage` | `GET` | 查询所选时间范围的用量汇总。 |
| `/token-usage/daily` | `GET` | 返回所选时间范围的用量汇总和按天统计的 `days` 列表。 |
| `/token-usage/events` | `GET` | 分页查询请求事件。 |
| `/token-usage/sessions` | `GET` | 分页查询会话汇总。 |

四个接口都支持 `period`：`today`（默认）、`this_week`、`last_7_days`、`this_month`、`last_30_days`、`lifetime`。旧值 `day`、`week`、`month` 也可使用。分页接口另支持 `page`（默认 `1`）和 `page_size`（默认 `20`）。接口使用普通网关 API Key 认证，路径不带 `/v1`。指标口径见[用量监控](usage.md#request-timing)。

只有管理员接口 `/admin/token-usage` 和 `/admin/token-usage/daily` 会返回上游凭据筛选选项 `upstreamCredentials`。

### Admin / 配置端点

这些端点用于本地管理操作，只接受 `auth.adminApiKey`。

| 端点                                 | 方法 | 说明                                                            |
| ------------------------------------ | ---- | --------------------------------------------------------------- |
| `GET /health`                        | `GET` / `HEAD` | 免认证健康探针（正常或未启用用量库时返回 `200`，用量库降级或关闭中时返回 `503`）。 |
| `GET /admin/diagnostics`             | `GET` | 返回网关运行健康度、运行时长、用量库状态、Responses WebSocket 连接池计数、脱敏后的冷却条目及各 Provider 健康摘要（需 Admin Key）。 |
| `GET /admin/config/model-mappings`   | `GET` | 返回当前 `config.json` 路径以及生效中的 `modelMappings` 映射。 |
| `POST /admin/config/model-mappings`  | `POST` | 只更新 `config.json` 里的 `modelMappings` 字段，并回传更新后的结果。 |
| `POST /admin/config/reload` | `POST` | 重新读取配置并刷新当前服务进程，无需重启。 |

刷新接口无需请求体，返回 `{ configPath, reloaded: true }`。修改 admin key 后，用修改前仍在生效的 key 发起刷新；无效 JSON 会保留上一次生效的配置。桌面端保存网关配置后会自动调用此接口。

设置 `COPILOT_API_LOG_FORMAT=json` 可将 handler 日志文件切换为按行分隔的 JSON（包含 `timestamp`、`level`、`logger`、可选 `traceId`、`message`），默认仍为纯文本格式。

使用 `--verbose` 启动网关后，可在 `execution-YYYY-MM-DD.log` 中按 `traceId` 查找同一请求的执行日志。日志目录默认为应用数据目录下的 `logs`，可通过 `COPILOT_API_LOG_DIR` 指定。每个请求的日志种类取决于执行路径。

- `execution.attempt` 记录模型或密钥故障转移流程中的每次尝试，包括首次调用。直接请求 `/:provider/v1/messages` 或 `/:provider/v1/responses` 时，如果只有一个密钥且使用默认策略，可能跳过该流程，因此没有这条日志。
- `execution.usage` 在网关结算用量时记录输入、输出、缓存和总 token 数。
- `execution.end` 在网关跟踪的请求结束时记录状态和耗时，包括失败或取消的请求。

Provider 管理支持在保存和删除时校验配置版本。

### Responses WebSocket 续接

内置 Codex 和 GitHub Copilot provider 的流式请求走上游 WebSocket 时，可复用同一连接上最近一次完整成功的 response，或受支持的中断检查点。优先使用不透明锚点：思考项的 `encrypted_content`，或工具调用的类型及 `call_id`。只有响应没有可用的不透明锚点，且最后一项为非空纯文本助手消息时，才使用该消息文本的 SHA-256 hash 兜底。锚点以 `response.output_item.done` 为准；终态输出只补齐缺失项。下轮请求仍从 input 尾部向前匹配不透明锚点；文本锚点只比较最后一条 `role: "assistant"` 消息，不向更早的文本查找。字符串和文本块统一为相同文本后比较，不去除空白。匹配成功后，跳过紧接着的助手内容，从下一条非助手内容（如用户消息或客户端工具结果）开始发送增量，并带上 `previous_response_id`。不保存助手文本或 item 数量，只保存 response ID、对应锚点和最新 input 压缩检查点的 hash。客户端可以使用 HTTP 接入；该优化仅作用于上游 WebSocket，走 HTTP 上游的请求保持原样。

锚点缺失或不匹配、没有新增 input、重新连接或压缩检查点变化时，均发送完整 input。最新完整响应没有可用锚点时，会清除旧检查点。客户端未收到的响应（例如已取消、但仍在该连接上完成的请求），或因中断以外的原因以 `incomplete` 结束的响应，同样会清除旧检查点，因为只能从该连接上最新的 response 续接。中断响应只有在 `status` 为 `incomplete` 且 `incomplete_details.reason` 为 `interrupted` 时，才可保存自身的 ID 和锚点。锚点不校验更早的历史；修改或重排历史后，需要显式传入 `previous_response_id: null` 或新建会话。自动续接 ID 被拒绝且尚未向客户端转发 response 事件时，最多用完整 input 重试一次；客户端显式传入的 response ID 保持不变。参见 [OpenAI WebSocket 续接协议](https://developers.openai.com/api/docs/guides/websocket-mode#how-continuation-works)。
