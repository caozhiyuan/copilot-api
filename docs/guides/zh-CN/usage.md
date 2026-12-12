# 用量监控

[项目首页](../../../README.zh-CN.md) · [文档目录](README.md) · [English](../en/usage.md)

> 保存 Token 用量历史需要 Bun >= 1.4.4 或 Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`。内置 `node:sqlite` 从 22.13.0 起可用；更早的 Node.js 上服务会正常运行，但无法保存 Token 用量历史。

<a id="token-usage-in-web-console"></a>

## Web 管理台的 Token 使用面板

构建了前端资源后（npm 发布包与 Docker 镜像已预构建；从源码运行可使用 `bun run start:web` 或先执行 `bun run build:web`），服务启动时会优先打印 Web 管理台地址：

`http://localhost:4141/console`

使用 `auth.adminApiKey` 登录后，切换到 **Token 使用** 标签页（与桌面端同款分析面板）即可查看整个网关的用量统计：

- **用量概览与时间范围**：**看板** 首页提供 **用量概览** 摘要并可一键跳转到 **Token 使用**；支持切换 `今天`、`本周`、`近 7 天`、`本月`、`近 30 天` 和 `全部` 六个周期。
- **全局统计指标**：通过 Admin Key 访问 `/admin/token-usage*` 接口，汇总全网关的总计、输入、输出、缓存读、缓存写、请求数与预估费用，不受普通 API Key 用量隔离限制。
- **按天趋势图**：支持按模型和指标筛选的交互式折线图。
- **模型明细与 Session 明细**：可在 **模型明细**（展示请求数、输入/输出/缓存 Token、缓存命中率、平均首 token、输出速度与预估费用）与分页的 **Session 明细** 之间切换。
- **事件明细**：分页查看逐条请求的时间、用户、模型、Session、Trace、各维度 Token、总耗时与费用。
- **订阅额度**：各服务商的订阅额度可在相邻的 **订阅额度** 标签页查看；如果只需要不登录 Admin Key 的只读看板，可继续使用下方的 `/usage-viewer`。

<a id="using-the-usage-viewer"></a>

## 打开用量看板

服务启动后，终端会显示用量看板地址。在浏览器中打开，即可查看请求用量、预估费用和各服务的订阅额度。

1. 启动服务。例如使用 Bun（推荐）：
   ```sh
   bunx --bun @jeffreycao/copilot-api start
   ```
2. 将终端显示的看板地址复制到浏览器中，通常是：
   `http://localhost:4141/usage-viewer`

### 看板里可以查看什么

- **服务地址（API Endpoint URL）**：通过网关的 `/usage-viewer` 打开时默认连接当前网关的 `/usage` 接口，也可通过 `endpoint` 查询参数或输入框切换到其他兼容的网关地址。
- **连接密钥（API Key）**：如果启用了 API Key 认证，可填入原始 API key（默认通过 `x-api-key` 请求头发送）或 `Authorization: Bearer <key>`。密钥保存在当前浏览器中，按服务的协议、主机和端口分别记住。切换到不同地址时，不会自动发送其他地址的密钥。
- **时间范围（Period）**：按时间范围查看数据：`today`（当前本地日历日至今）、`this_week`（本周一 00:00 至现在）、`last_7_days`（滚动 7 个日历日至现在）、`this_month`（本月 1 日 00:00 至现在）、`last_30_days`（滚动 30 个日历日至现在）和 `lifetime`（从最早记录事件至现在）。默认选择 Today，选择器旁会显示具体日期范围；切换时 URL 参数会自动同步，方便收藏和分享。旧版取值 `day`、`week`、`month` 仍被兼容，会自动映射到对应的新值。
- **刷新数据（Refresh）**：点击 "Refresh" 按钮加载或刷新使用数据。页面加载时也会自动拉取数据。
- **订阅额度标签页**：集中查看 Copilot、Codex、xAI 和 OpenCode Go 的额度卡片，包含 models.dev 标识、剩余额度、余额及本地重置时间。打开此标签页时按需加载，支持单独刷新和全部刷新，并兼容 Codex Business 工作区 Credits、成员上限及 OpenCode Go 的滚动 5 小时 / 每周 / 每月额度。可用 `&tab=subscriptions` 收藏此标签页。
- **用量汇总（Token Usage）**：汇总当前周期的 Total、Input、Output、Cache Read、Cache Write、Requests 和预估费用。
- **趋势图**：提供按所选周期、模型和指标筛选的折线趋势图，点击数据点可查看用量明细；Lifetime 图表数据从每日数据桶中采样，最多显示 180 个点，以便查看长期趋势。
- **模型明细（Model Breakdown）**：按模型列出当前时间范围的请求数、输入/输出/缓存 token 和预计费用。
- **请求记录（Request Events）**：逐条查看请求的时间、模型、请求 ID 和 Token 用量，支持翻页。
- **通过链接指定设置**：也可通过 `endpoint` 和 `period` 查询参数直接指定 API 端点与时间范围。例如：
  `http://localhost:4141/usage-viewer?endpoint=http://your-api-server/usage&period=this_week`

### 图片用量与费用

图片生成和编辑也会进入 Token Usage 的事件、模型、日期和 session 汇总，记录实际转发的模型。Codex 请求省略 `model` 时，按其默认模型 `gpt-image-2` 记录和估价。Codex 保存上游报告的输入、输出和总 token，使用图片/文本 token 明细按内置的 OpenAI 官方 API 单价估算美元费用，内置计价仅支持 GPT Image 2 和 2.5（含版本名和日期快照）；这是 API 价格参考值，不代表 Codex 订阅额外扣费。未返回明细时，输入按文本、输出按图片估算；其他模型保留 token，不猜测价格。

xAI 使用上游 `usage.cost_in_usd_ticks` 报告的费用（`10^10` ticks = 1 USD），不内置图片价格。只返回费用时仍计入请求数和费用汇总，token 显示为 0，表示上游未报告 token。没有有效 token 或有效费用的响应不新增记录。

开启 verbose 日志后，图片响应记录 JSON 中除 `data` 外的元数据，流式图片 base64 也会省略；编辑请求记录 prompt、模型和其他参数，图片 base64 使用占位标记，multipart 文件仅记录名称、类型和大小。

### 视频费用

查询 xAI 视频任务返回 `status: "done"` 且包含有效 `usage.cost_in_usd_ticks` 时，费用会写入 SQLite 的 `token_usage_events`，端点标记为 `videos_generations`，并进入事件、模型、日期和 session 汇总。换算规则为 `10^10` ticks = 1 USD，例如 `11300000000` ticks 记录为 1.13 USD；上游未报告 token 时，各 token 字段为 0。

SQLite 按 provider、端点和上游任务 ID 去重，同一任务重复查询或重启后查询都只记录一次。未完成、失败或缺少有效费用的任务不新增费用记录。开启 `--verbose` 后，查询响应的完整 body 写入 `videos-handler-YYYY-MM-DD.log` 中的 `videos.result.response.body`。

### 看板截图

<p align="center">
  <img src="../../screenshots/usage-viewer.png" alt="Copilot API Usage Viewer 页面" width="900" />
</p>

<a id="request-timing"></a>

### 请求计时

桌面端与 Web 管理台的 **Token 使用 → 模型明细** 以及 Usage Viewer 的 **Model Breakdown** 显示所选时间范围的平均首 Token 延迟与输出速度。请求记录显示主请求耗时。网关执行 Safeguard 审核时，第二行用 🛡 标出额外等待时间，悬停可查看两项耗时及总耗时。`—` 表示没有可用的测量数据。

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
