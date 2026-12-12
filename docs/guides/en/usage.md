# Usage Monitoring

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/usage.md)

> Token usage history requires Bun >= 1.4.4 or Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`. Built-in `node:sqlite` has existed since 22.13.0; on older Node.js the server still runs, but token usage storage is disabled.

## Token Usage in Web Console

When Web Console assets are built (pre-built in npm packages and Docker images; from source run `bun run start:web` or `bun run build:web`), the server prints the Web Console URL first at startup:

`http://localhost:4141/console`

Sign in with `auth.adminApiKey` and open the **Token usage** tab (shared with the Desktop app) to view gateway-wide analytics:

- **Usage Snapshot & Period Selector**: The **Dashboard** tab shows a **Usage snapshot** summary that jumps straight into **Token usage**. Switch across six time ranges: `Today`, `This week`, `7 days`, `This month`, `30 days`, and `Lifetime`.
- **Gateway-wide Metrics**: Reads from `/admin/token-usage*` using Admin Key authentication, displaying Total, Input, Output, Cache read, Cache write, Requests, and estimated Cost across all API keys regardless of per-key usage isolation.
- **Daily Trend Chart**: Interactive trend chart with model and metric filters.
- **Model & Session Breakdown**: Switch between **Model breakdown** (requests, input/output/cache tokens, cache hit rate, Avg. TTFT, Output speed, and estimated cost) and paginated **Session breakdown**.
- **Event Details**: Paginated request list showing Time, User, Model, Session, Trace, token counts, Duration, and Total Cost.
- **Subscription Quotas**: Provider subscription allowances are available in the adjacent **Subscriptions** tab. For read-only usage viewing without Admin Key login, use `/usage-viewer` below.

## Using the Usage Viewer

Open the usage viewer URL printed by the server to inspect request usage, estimated costs, and provider subscription allowances.

1.  Start the server. For example, using Bun (recommended):
    ```sh
    bunx --bun @jeffreycao/copilot-api start
    ```
2.  The server will output a URL to the usage viewer. Copy and paste this URL into your browser. It will look something like this:
    `http://localhost:4141/usage-viewer`

### What the dashboard shows

- **API Endpoint URL**: When opened from the gateway's `/usage-viewer` route, the dashboard automatically connects to that gateway's `/usage` endpoint. You can also override it with the `endpoint` query parameter or manually switch to any other compatible API endpoint.
- **API Key Authentication**: If API Key authentication is enabled, enter a raw API key (sent as the `x-api-key` header) or `Authorization: Bearer <key>`. Credentials are remembered in the browser's local storage per endpoint origin, and switching to a different endpoint origin does not automatically send the previous credential.
- **Period Selector**: Choose from six time ranges: `today` (the current local calendar day so far), `this_week` (Monday at 00:00 through now), `last_7_days` (the rolling seven calendar days through now), `this_month` (the first day of the current month at 00:00 through now), `last_30_days` (the rolling 30 calendar days through now), and `lifetime` (the earliest recorded event through now). Today is selected by default, and the exact date range appears next to the selector. The URL query parameter updates automatically when you switch, making it easy to bookmark and share. The legacy values `day`, `week`, and `month` are still accepted and mapped to their new equivalents.
- **Fetch Data**: Click the "Refresh" button to load or refresh the usage data. The dashboard also fetches data automatically on page load.
- **Subscriptions tab**: View Copilot, Codex, xAI, and OpenCode Go quota cards with models.dev logos, remaining allowance, balances, and local reset times. Load quotas only when this tab opens; use per-provider refresh or Refresh all. Codex Business workspace credits/member limits and OpenCode Go rolling 5-hour/weekly/monthly allowances are supported. Bookmark the tab with `&tab=subscriptions`.
- **Token Usage Metric Cards**: See a summary of Total, Input, Output, Cache Read, Cache Write, Requests, and estimated cost for the current period.
- **Trend Chart**: An interactive line chart with model and metric filters for the selected period. Click a data point to inspect the usage breakdown for a day; Lifetime chart data is sampled from the daily buckets and capped at 180 points for readability.
- **Model Breakdown Table**: A per-model summary of requests, input/output/cache tokens, and estimated cost for the selected period.
- **Request Events (Paginated)**: A time-sorted list of request event records with pagination support, showing timestamps, models, request IDs, and token counts.
- **URL-based Configuration**: You can also specify the API endpoint and period directly via `endpoint` and `period` query parameters. For example:
  `http://localhost:4141/usage-viewer?endpoint=http://your-api-server/usage&period=this_week`

### Image usage and costs

Image generations and edits appear in token usage events and model, daily, and session summaries under the actual forwarded model. Codex requests that omit `model` are recorded and priced under its default, `gpt-image-2`. Codex records upstream input, output, and total tokens and estimates USD costs using built-in official OpenAI API rates for image/text tokens. Built-in pricing supports only GPT Image 2 and 2.5, including named variants and dated snapshots. These are API price estimates, not additional Codex subscription charges. Without modality details, input is estimated as text and output as images; other models retain tokens without a price estimate.

xAI uses the upstream `usage.cost_in_usd_ticks` amount (`10^10` ticks = 1 USD), with no built-in image prices. Cost-only responses still count toward request and cost totals; zero token counts mean no tokens were reported. Responses without valid tokens or a valid cost do not create events.

Verbose logs include image response JSON metadata except `data` and streamed image base64. Edit request logs retain prompts, models, and parameters, replacing image base64 with placeholders; multipart files log only names, MIME types, and sizes.

### Video costs

When an xAI video result query returns `status: "done"` with valid `usage.cost_in_usd_ticks`, the cost is saved in SQLite's `token_usage_events` under `videos_generations` and included in event, model, daily, and session summaries. The conversion is `10^10` ticks = 1 USD: `11300000000` ticks records 1.13 USD. Token fields remain zero when the upstream does not report tokens.

SQLite deduplicates by provider, endpoint, and upstream task ID, so repeated queries and queries after a restart record the same task only once. Unfinished or failed jobs and results without a valid cost do not create cost events. With `--verbose`, the complete query response body is logged as `videos.result.response.body` in `videos-handler-YYYY-MM-DD.log`.

### Usage Viewer Screenshot

<p align="center">
  <img src="../../screenshots/usage-viewer.png" alt="Copilot API usage viewer" width="900" />
</p>

<a id="request-timing"></a>

### Request timing

Desktop and Web Console **Token usage → Model breakdown** and Usage Viewer **Model Breakdown** display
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
