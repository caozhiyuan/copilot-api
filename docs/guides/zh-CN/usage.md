# 用量监控

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/usage.md)

> 保存 Token 用量历史需要 Bun >= 1.4.4 或 Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`。内置 `node:sqlite` 从 22.13.0 起可用；更早的 Node.js 上服务会正常运行，但无法保存 Token 用量历史。

<a id="token-usage-in-web-console"></a>

## Web 管理台的 Token 使用面板

打开 [Web 管理台](http://localhost:4141/console)，使用 `auth.adminApiKey` 登录，在 **看板 → 用量概览** 点击 **Token 使用**。管理员通过 `/admin/token-usage` 系列接口查看全网关统计，也可以按 API Key 筛选。只想查用量时，可直接打开[只读用量页](http://localhost:4141/console/usage)。

npm 发布包、Docker 镜像和桌面安装包已包含 Web 管理台。源码启动可运行 `bun run start:web`，或先用 `bun run build:web` 构建前端，再启动网关。

- **时间范围**可选今天、本周、近 7 天、本月、近 30 天和全部。选择今天以外的周期后，可在按天趋势图中筛选模型和指标。
- **模型明细与 Session 明细**：可在 **模型明细**（展示请求数、输入/输出/缓存 Token、缓存命中率、平均首 token、输出速度与预估费用）与分页的 **Session 明细** 之间切换。
- **事件明细**按页列出请求时间、用户、模型、Session、Trace ID、Token 用量、耗时与费用。
- **请求记录**支持按 Trace ID 搜索。点击记录打开 **请求详情**，可查看模型映射、上游路由、重试过程和耗时。网关执行 Safeguard 审核时，总耗时已包含审核时间。若保留了审核请求的记录，可点击 **查看 Safeguard 请求** 打开独立详情。
- **订阅额度**：各服务商的订阅额度可在相邻的 **订阅额度** 标签页查看。

## 仅查看用量

在 Web 管理台登录页选择 **仅查看用量**，或直接打开 [只读用量页](http://localhost:4141/console/usage)。桌面端启动网关后，可在 **看板 → 服务地址** 旁点击 **打开 Web 管理台**。

- 网关要求认证时，输入普通 API Key，也可粘贴 `x-api-key: <key>` 或 `Authorization: Bearer <key>`。未启用认证时会自动加载。密钥仅在当前浏览器标签页的会话中保存，点击 **切换 API Key** 即可清除。
- 页面只连接当前网关。查看其他网关时，请打开该网关的 `/console/usage`。远程访问请使用 HTTPS。
- 只读模式使用 `/token-usage` 系列接口，支持用量汇总、趋势、模型、Session 和请求明细。开启 `auth.isolateApiKeyUsage` 后，只显示当前 Key 的用量，并隐藏 **订阅额度**。未开启时，可在该标签页查看 Copilot、Codex、xAI 和 OpenCode Go 的额度、余额和重置时间，支持单独或全部刷新。
- 使用普通 API Key 登录后，可在 **请求记录** 按完整 Trace ID 搜索，或从 **事件明细** 打开请求，查看首 Token、生成和 Safeguard 审核耗时、重试、Token 用量与费用。若保留了审核请求，还可打开其独立详情。Trace 与事件明细共用 `auth.isolateApiKeyUsage` 设置。开启时只能查看当前 Key 的 Trace，关闭时可查看所有 Key 的 Trace。匿名访问不提供 Trace。只读 Trace 会展示 usage 模型名称（包括 Safeguard 审核模型），隐藏上游账号、服务商、请求与实际模型映射和重试路由，也不支持诊断导出。
- 可收藏[本周用量](http://localhost:4141/console/usage?period=this_week)或[订阅额度](http://localhost:4141/console/usage?tab=subscriptions)。`period` 支持 `today`（默认）、`this_week`、`last_7_days`、`this_month`、`last_30_days` 和 `lifetime`。请勿将密钥放入链接。

### 如何配置客户端？

打开[客户端接入](http://localhost:4141/console/usage?tab=clients)，选择客户端和终端环境，复制命令或下载配置文件。Codex 和 Claude Code 只列出当前 API Key 允许的模型。**在配置和命令中包含当前 API Key** 默认开启，预览、复制和下载的内容会包含明文密钥，请勿分享。关闭后使用 `YOUR_API_KEY` 占位符。未启用鉴权时使用 `dummy`。

### 可用模型和模型明细有什么区别？

[可用模型](http://localhost:4141/console/usage?tab=models)列出当前 API Key 调用 `/models` 返回的模型。可以按模型 ID、名称或厂商搜索，复制模型 ID，或展开查看原始 JSON。即使开启了用量隔离，也能查看这个列表。

点击模型数量旁的 **查看详情** 可在弹窗中浏览和搜索模型。桌面端和 Web 管理台的 **看板 → 可用模型** 卡片也有这个入口。

**Token 使用 → 模型明细** 只列出所选时间范围内有用量记录的模型。比如今天还没用过某个模型，它可以出现在 **可用模型** 中，但不会出现在今天的 **模型明细** 中。

## 用量与费用

桌面端、Web 管理台和只读页共用同一套用量卡片。总计、输入、输出、缓存读、缓存写、缓存命中率和请求数占 7 张卡片，每种计费货币再单独显示一张费用卡片。没有费用记录时，费用显示为 `—`。

卡片按窗口宽度每行显示 2、4 或 8 张，超出后自动换行。例如，同时有美元、人民币和欧元费用时，全部 10 张卡片都会显示。

### 图片用量与费用

图片生成和编辑也会进入 Token Usage 的事件、模型、日期和 session 汇总，记录实际转发的模型。Codex 请求省略 `model` 时，按其默认模型 `gpt-image-2` 记录和估价。Codex 保存上游报告的输入、输出和总 token，使用图片/文本 token 明细按内置的 OpenAI 官方 API 单价估算美元费用，内置计价仅支持 GPT Image 2 和 2.5（含版本名和日期快照）；这是 API 价格参考值，不代表 Codex 订阅额外扣费。未返回明细时，输入按文本、输出按图片估算；其他模型保留 token，不猜测价格。

xAI 使用上游 `usage.cost_in_usd_ticks` 报告的费用（`10^10` ticks = 1 USD），不内置图片价格。只返回费用时仍计入请求数和费用汇总，token 显示为 0，表示上游未报告 token。没有有效 token 或有效费用的响应不新增记录。

开启 verbose 日志后，图片响应记录 JSON 中除 `data` 外的元数据，流式图片 base64 也会省略；编辑请求记录 prompt、模型和其他参数，图片 base64 使用占位标记，multipart 文件仅记录名称、类型和大小。

### 视频费用

查询 xAI 视频任务返回 `status: "done"` 且包含有效 `usage.cost_in_usd_ticks` 时，费用会写入 SQLite 的 `token_usage_events`，端点标记为 `videos_generations`，并进入事件、模型、日期和 session 汇总。换算规则为 `10^10` ticks = 1 USD，例如 `11300000000` ticks 记录为 1.13 USD；上游未报告 token 时，各 token 字段为 0。

SQLite 按 provider、端点和上游任务 ID 去重，同一任务重复查询或重启后查询都只记录一次。未完成、失败或缺少有效费用的任务不新增费用记录。开启 `--verbose` 后，查询响应的完整 body 写入 `videos-handler-YYYY-MM-DD.log` 中的 `videos.result.response.body`。

<a id="request-timing"></a>

### 请求计时

桌面端与 Web 管理台的 **Token 使用 → 模型明细** 显示所选时间范围的平均首 Token 延迟与输出速度。请求记录显示主请求耗时。网关执行 Safeguard 审核时，第二行用 🛡 标出额外等待时间，悬停可查看两项耗时及总耗时。`—` 表示没有可用的测量数据。

- **首 Token 延迟（TTFT）**：网关通过认证后开始计时，直到收到模型开始思考的标记或第一段有效输出。它包含上传请求、解压和等待上游的时间；不一定等到答案文字出现才结束。
- **总耗时**：从同一个起点算起，直到响应接收完毕。
- **审核等待时间**：仅记录网关实际等待 Safeguard 审核的时间，包括审核失败或超时前的等待。未发起审核、上游原生审核和历史记录的该字段为空，计算时按零扣除。审核模型的用量仍单独记录。
- **输出速度**：按上游报告的输出 Token 数和生成耗时估算，计算方式如下。查看这些指标不需要启用 `COPILOT_API_PLUGINS`。

```text
主请求耗时（ms）= duration_ms - (safeguard_duration_ms ?? 0)
输出速度（tok/s）= output_tokens * 1000 / (主请求耗时 - first_token_ms)
```

这是请求侧的估算值，token 数采用上游报告的输出用量，思考 token 是否计入取决于上游口径。耗时包含观察到思考开始后的思考、传输和客户端读取等待。`request_outcome` 描述 HTTP/响应体完成情况，并记录流式协议失败：即使 SSE 响应以 HTTP 200 正常结束，出现 `error` 或 `response.failed` 事件也会记为 `error`；取消仍记为 `cancelled`。该字段不表示模型一定成功。

- 单条事件的速度要求请求正常完成、只有一条 usage、输出 token 数大于零且生成耗时大于零。非流式、完整结果合成的流、原始透传和无法观察首 token 的请求保持空值。取消、传输错误、SSE 协议失败和未结束的请求不计算速度。
- 模型平均首 token 延迟按有效的完整请求计算，每个请求计一次。模型速度为有效输出 token 总数除以对应生成耗时之和。同一请求的多条同模型 usage 合并输出量，耗时只计一次；单条事件无法分摊总耗时，因此其速度为空。
- 同一请求切换过多个模型时，不纳入模型性能统计，token 和费用总量照常统计。usage 跨越所选周期或日边界的请求不纳入对应桶的计时，避免将部分用量除以完整耗时。零输出或生成耗时为零的有效请求仍可参与平均首 token 统计，但不参与速度统计。缺失值不按零处理。

## 存储与转发的技术说明

计时使用单调时钟，并复用已经解析的流事件，不需要再次读取或解析响应。

图片请求仍在 SQLite 中记录请求 ID、总耗时和完成/取消状态，不再发布网关插件事件；图片首 token 延迟仍为空。JSON 的 `model` 位于前部时直接流式转发，模型改写也按块处理；模型位于后部及 xAI 格式转换时，大请求体/字符串使用临时文件暂存，暂存请求上限为 512 MiB，使用后自动清理。verbose JSON 日志在转发过程中提取元数据，不完整缓存请求体。

已有 SQLite 用量库会自动增加 `request_id`、`first_token_ms`、`duration_ms`、`safeguard_duration_ms`、`request_outcome` 五个可空计时字段。另增加 `user_agent TEXT NOT NULL DEFAULT ''`，保存传入 User-Agent 的前 64 个字符，与插件或计时是否启用无关；缺失请求头和历史记录使用空字符串。请求 ID 为每次 HTTP 请求单独生成，不使用调用方可能重复传入的 trace ID。原有 token、费用、session 统计方式不变，没有有效用量的请求不新增记录。用量到达时照常保存，响应结束后补齐计时；结束后才到达的用量直接携带完整计时。通过现有刷新操作查看完成后的数据，历史记录不回填。

`/token-usage/events` 返回上述计时字段、`user_agent` 及可空的 `output_tokens_per_second`。`/token-usage` 和 `/token-usage/daily` 的模型条目（含每日模型数据）返回可空的 `average_first_token_ms` 和 `output_tokens_per_second`。沿用现有 usage 的模型字段聚合，即计费统计所用的实际上游目标模型。
