# Usage Monitoring

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/usage.md)

> Token usage history requires Bun >= 1.4.4 or Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`. Built-in `node:sqlite` has existed since 22.13.0; on older Node.js the server still runs, but token usage storage is disabled.

## Token Usage in Web Console

Open the [Web Console](http://localhost:4141/console), sign in with `auth.adminApiKey`, and choose **Token usage** from **Dashboard → Usage snapshot**. Administrators can view gateway-wide statistics from the `/admin/token-usage` endpoints or filter by API key. To check usage without an administrator key, open the [read-only report](http://localhost:4141/console/usage).

The npm package, Docker images, and Desktop installers include the Web Console. From source, run `bun run start:web` or build the frontend with `bun run build:web` before starting the gateway.

- **Time range** offers Today, This week, 7 days, This month, 30 days, and Lifetime. For any period except Today, the daily trend chart lets you filter by model and metric.
- **Model & Session Breakdown**: Switch between **Model breakdown** (requests, input/output/cache tokens, cache hit rate, Avg. TTFT, Output speed, and estimated cost) and paginated **Session breakdown**.
- **Event details** lists the time, user, model, session, trace ID, token counts, duration, and cost for each request, with pagination.
- **Request history** lets you search by trace ID. Select a row to open **Request details** and inspect model mappings, upstream routing, retries, and timing. For a gateway-run Safeguard review, the total already includes the review time. Select **View Safeguard request** to open the reviewer’s own trace when retained.
- **Subscription Quotas**: Provider subscription allowances are available in the adjacent **Subscriptions** tab.

## Read-only usage

Select **View usage only** on the Web Console sign-in page or open [read-only usage](http://localhost:4141/console/usage). With the Desktop server running, select **Open Web Console** beside the service addresses on the dashboard.

- If authentication is enabled, enter a regular API key, `x-api-key: <key>`, or `Authorization: Bearer <key>`. Otherwise the report loads automatically. The key stays in this tab’s session storage until you select **Switch API key** or close the tab.
- Reports connect only to the current gateway. To view another gateway, open its `/console/usage` page. Use HTTPS for remote access.
- The report uses the `/token-usage` endpoints for totals, trends, models, sessions, and events. With `auth.isolateApiKeyUsage` enabled, it shows only the current key’s usage and hides **Subscriptions**. Otherwise that tab displays quotas, balances, and reset times for Copilot, Codex, xAI, and OpenCode Go. Refresh one provider or all at once.
- Sign in with a regular API key to search **Request history** by exact trace ID or open a request from **Event details**. Inspect first-token, generation and Safeguard timing, retries, tokens and costs. Open the separate Safeguard request when retained. Traces follow the same `auth.isolateApiKeyUsage` setting as events. When enabled, only traces for the current key are visible. When disabled, users can see traces for all keys. Anonymous sessions have no trace access. Read-only traces show usage model names, including Safeguard reviewer models, omit upstream accounts, providers, requested/actual model mappings and retry routing, and do not support diagnostic exports.
- Bookmark [this week’s usage](http://localhost:4141/console/usage?period=this_week) or [subscriptions](http://localhost:4141/console/usage?tab=subscriptions). The `period` parameter accepts `today` (default), `this_week`, `last_7_days`, `this_month`, `last_30_days`, and `lifetime`. Keep keys out of URLs.

### How do I configure a client?

Open [Client integrations](http://localhost:4141/console/usage?tab=clients), select a client and terminal, then copy the commands or download the files. Codex and Claude Code list only models allowed by your current API key. **Include the current API key in files and commands** is on by default. Keep previews, copies and downloads private because they contain your key in plain text. Turn the switch off to use `YOUR_API_KEY` instead. Gateways with authentication disabled use `dummy`.

### How do available models differ from the model breakdown?

[Available models](http://localhost:4141/console/usage?tab=models) lists the models returned by `/models` for the current API key. Search by ID, name, or vendor, copy a model ID, or expand the original JSON. This list remains available when usage isolation is enabled.

Select **View details** next to the model count to browse and search models in a dialog. The **Dashboard → Available models** card on Desktop and in the Web Console has the same button.

**Token usage → Model breakdown** only lists models with usage recorded during the selected period. A model you haven’t used today can appear in **Available models** while staying absent from today’s breakdown.

## Usage and costs

Desktop, Web Console, and the read-only report share seven metric cards for total tokens, input, output, cache reads, cache writes, cache hit rate, and requests. Each billing currency gets its own cost card. When no costs are recorded, the cost card shows `—`.

Depending on window width, cards wrap after 2, 4, or 8 columns. For example, a report with USD, CNY, and EUR costs displays all 10 cards.

### Image usage and costs

Image generations and edits appear in token usage events and model, daily, and session summaries under the actual forwarded model. Codex requests that omit `model` are recorded and priced under its default, `gpt-image-2`. Codex records upstream input, output, and total tokens and estimates USD costs using built-in official OpenAI API rates for image/text tokens. Built-in pricing supports only GPT Image 2 and 2.5, including named variants and dated snapshots. These are API price estimates, not additional Codex subscription charges. Without modality details, input is estimated as text and output as images; other models retain tokens without a price estimate.

xAI uses the upstream `usage.cost_in_usd_ticks` amount (`10^10` ticks = 1 USD), with no built-in image prices. Cost-only responses still count toward request and cost totals; zero token counts mean no tokens were reported. Responses without valid tokens or a valid cost do not create events.

Verbose logs include image response JSON metadata except `data` and streamed image base64. Edit request logs retain prompts, models, and parameters, replacing image base64 with placeholders; multipart files log only names, MIME types, and sizes.

### Video costs

When an xAI video result query returns `status: "done"` with valid `usage.cost_in_usd_ticks`, the cost is saved in SQLite's `token_usage_events` under `videos_generations` and included in event, model, daily, and session summaries. The conversion is `10^10` ticks = 1 USD: `11300000000` ticks records 1.13 USD. Token fields remain zero when the upstream does not report tokens.

SQLite deduplicates by provider, endpoint, and upstream task ID, so repeated queries and queries after a restart record the same task only once. Unfinished or failed jobs and results without a valid cost do not create cost events. With `--verbose`, the complete query response body is logged as `videos.result.response.body` in `videos-handler-YYYY-MM-DD.log`.

<a id="request-timing"></a>

### Request timing

The **Token usage → Model breakdown** tab in Desktop and Web Console displays
average TTFT and output speed immediately before Total Tokens for the selected
period. Request Events display the main request duration. When the gateway waits
for a Safeguard review, 🛡 shows the extra wait. Hover for the breakdown and total. Missing
measurements, including historical rows, display `—`.

TTFT starts after authentication, before upload/decompression, and ends on the
first observable thinking-start marker or eligible output. Thinking starts count
without exposed reasoning text. Total duration ends when the response body
finishes. Both use a monotonic clock. Timing reuses the already-parsed stream
and works without `COPILOT_API_PLUGINS`. The review wait includes time spent
waiting for failed or timed-out reviews. Skipped reviews, upstream-native reviews,
and historical rows have no measured wait. Reviewer usage remains separate.

```text
main_request_ms = duration_ms - (safeguard_duration_ms ?? 0)
output_tokens_per_second = output_tokens * 1000 / (main_request_ms - first_token_ms)
```

This is a request-side estimate using upstream-reported output tokens, including
whatever reasoning tokens the upstream counts. It includes thinking after the
observed start, delivery, and client backpressure. `request_outcome` describes
HTTP/body completion and streaming protocol failures: an `error` or
`response.failed` SSE event is recorded as `error` even when the response closes
with HTTP 200. A cancellation remains `cancelled`. It does not certify model
success.

- Per-event speed requires a completed request with exactly one usage row,
  positive output tokens, and positive generation duration. Non-streaming,
  synthetic-from-complete-result, raw passthrough, and unobservable streams have
  null TTFT/speed. Cancelled, errored (including SSE protocol failures), and
  unfinished requests have null speed.
- Model average TTFT counts each valid completed request once. Model speed is
  the sum of eligible output tokens divided by the sum of their generation
  durations, rather than an average of individual rates. A request with multiple
  same-model usage rows contributes its combined output and duration once;
  per-event speeds remain null because time cannot be attributed to one row.
- Mixed-model requests are excluded from model timing; their token/cost totals
  remain included. Requests with usage spanning a period/day boundary are also
  excluded from that bucket's timing to avoid using partial usage with a full
  duration. Zero-output or zero-generation-duration samples can contribute TTFT
  but do not contribute to speed. Missing timing never counts as zero.

## Storage and forwarding details

Image requests also include request IDs, total duration, and completion/cancellation outcomes in SQLite, without publishing gateway plugin events. Image TTFT remains unset. JSON requests with an early `model` stream upstream, including model rewrites. Late models and xAI format conversion use temporary files for large bodies/strings, with a 512 MiB staging limit and automatic cleanup; verbose JSON logging observes the forwarding stream without buffering the full body.

SQLite automatically adds nullable `request_id`, `first_token_ms`, `duration_ms`,
`safeguard_duration_ms`, and `request_outcome` columns to existing usage databases. It also adds
`user_agent TEXT NOT NULL DEFAULT ''`: each usage row stores the first 64
characters of the incoming User-Agent, independently of plugin/timing activation.
Missing headers and historical rows have an empty string. Request IDs are generated
per HTTP request, independently of caller-supplied/reused trace IDs. Token, cost,
and session accounting stay unchanged; zero-usage requests do not create rows.
Usage is saved as soon as it arrives, then timing is completed when the response
ends. Usage arriving after completion carries the final timing directly. Refresh
the existing viewer to see completed timing; old rows are not backfilled.

`/token-usage/events` exposes these timing fields, `user_agent`, and nullable
`output_tokens_per_second`. Model entries in `/token-usage` and
`/token-usage/daily` expose nullable `average_first_token_ms` and
`output_tokens_per_second`, including daily model buckets. Aggregation is by the
existing usage model (the resolved upstream target used for accounting).
