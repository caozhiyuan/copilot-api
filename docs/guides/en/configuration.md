# Configuration Reference

[Home](../../../README.md) · [Documentation](README.md) · [简体中文](../zh-CN/configuration.md)

## Configuration (config.json)

Most settings can keep their defaults. Change only the fields you need. A provider is a model service such as Codex, DeepSeek, or DashScope.

- **Location:** `~/.local/share/copilot-api/config.json` (Linux/macOS) or `%USERPROFILE%\.local\share\copilot-api\config.json` (Windows).
- **Default configuration example:**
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

### Access keys

- **auth.apiKeyConfigs:** Client gateway key configurations. Each object has a stable `id` and `key`, with optional `name`, `enabled`, `expiresAt`, `allowedModels`, and `quota`. Defaults are enabled, no expiration, all models, and unlimited quota. An explicit `allowedModels: []` denies all model calls. Before forwarding a model request, the gateway checks patterns such as `codex/*` against the resolved `provider/model`. Model discovery can list models outside the key's allowed patterns. Authentication uses `x-api-key` or `Authorization: Bearer`.
- **auth.isolateApiKeyUsage:** PostgreSQL shared configuration always enforces isolation, even if an imported or older document contains `false`. The Web Console cannot disable it. In single-node file mode it defaults to `false` and can be changed in API Keys. With isolation enabled, each regular key sees only its own usage and the web Subscriptions tab is hidden. Subscription usage endpoints then return 403 for regular keys. Refresh the web page after changing this setting. Admin usage queries and per-key spending accounting are unaffected.

- **auth.adminApiKey:** Single admin key used only for `/admin/*` routes. If missing, the server generates a random key at startup and writes it back to `config.json`. Requests use the same `x-api-key` or `Authorization: Bearer` headers, but regular `auth.apiKeyConfigs` never grant access to `/admin/*`.

### Provider configuration

- **providers:** Global upstream provider map. Each provider key (for example `dashscope`) becomes a route prefix (`/dashscope/v1/messages`). Supports `type: "anthropic"`, `type: "openai-compatible"`, `type: "openai-responses"`, and `type: "google"`. Top-level clients can also use `model: "dashscope/model-id"` with `/v1/messages`, `/v1/messages/count_tokens`, `/v1/responses`, and `/v1/chat/completions`; the gateway strips the `dashscope/` prefix before forwarding upstream. The `/v1/responses` route for `anthropic`, `openai-compatible`, and `google` providers uses the Responses Lite → Messages adapter; `openai-compatible` providers then reuse the Messages → Chat translation. Codex clients (`User-Agent` starting with `codex`) also use the adapter for non-`gpt-*` models on `openai-responses` providers. `GET /v1/models` aggregates enabled provider models with `provider/model-id` IDs, while the top-level Codex-UA catalog also merges these adaptable models as `use_responses_lite` entries. Use `GET /dashscope/v1/models` for a single provider's raw model list.
  - `enabled` defaults to `true` if omitted.
  - `agentsModels` (optional): Raw upstream model IDs shown in Codex, Claude Code, DeepSeek, and OpenCode gateway discovery. Omit for automatic discovery or use `[]` to hide this provider's models from these clients. Enter IDs without `my-claude-`, `[1m]`, or the gateway provider prefix. Explicit lists override default Codex model exclusions, but Codex, Claude, and DeepSeek always exclude image-only models, including explicit selections. OpenCode can still discover image-only models; include their raw IDs in explicit lists, such as `gpt-image-2` under `codex`. This setting does not restrict model calls or the ordinary aggregated catalogs used by the desktop Dashboard and web viewer.
    Legacy `codexModels` selections migrate to `agentsModels` on startup and configuration writes. If both fields exist, `agentsModels` takes precedence, including an empty array; the old field is removed from disk.
  - `baseUrl` should be provider API base URL without the final endpoint. For Anthropic providers, omit `/v1/messages`; for OpenAI-compatible providers, omit `/v1/chat/completions`; for OpenAI Responses providers, omit `/v1/responses`. Google providers accept `https://generativelanguage.googleapis.com` or a base URL ending in `/v1beta`, `/v1`, or `/v1alpha`; `/v1beta` is added when no version is specified.
  - `modelsDevProviderId` (optional): Written when custom authorization selects a models.dev provider. In that case, `baseUrl` is the API URL supplied by models.dev (or your edited value), and the gateway appends `/messages`, `/chat/completions`, or `/responses` directly. Model-level protocol and USD pricing metadata from the cached catalog are applied when available; model-level API URL overrides apply while `baseUrl` matches the catalog's provider URL. Explicit `models.<id>.pricing` takes precedence. For manually entered non-Google providers, the gateway reuses a trailing `/v1` or adds `/v1` before the endpoint name. Google providers use the native `/models/{model}:generateContent` or `:streamGenerateContent` endpoints.
  - `apiKey` is the upstream provider key. It is required unless `apiKeys` provides at least one valid key, or the provider uses `azure-entra` or OAuth authentication on the built-in `codex` and `xai` providers. Supports literal keys or `env:VAR_NAME` (resolved from process environment variables; invalid references or unset/empty variables are skipped with a warning).
  - Optional `apiKeys` lists upstream API keys in order for regular API-key providers and supports `env:VAR_NAME` references. When both `apiKey` and `apiKeys` are set, the pool starts with `apiKey` followed by the entries in `apiKeys`, with empty entries skipped and duplicate resolved keys removed. Azure Entra and OAuth providers use their resolved access tokens. On retryable upstream failures (`429`/`402`, `401`/`403`, `5xx`, headers timeout, or network errors), the gateway places the failing key in cooldown, retries with the next healthy key (up to 3 attempts per request), and pins active sessions to the last healthy key for 5 minutes.
  - The optional `apiKeyStrategy` defaults to `"failover"`, which uses the configured order. `"session-balanced"` uses a stable hash of the session ID to distribute sessions among healthy keys. It prefers the gateway's root session ID when present and uses the configured key order for requests without a session ID. The same cooldown and retry rules apply.
  - `authType` (optional): Controls upstream authentication. Supports `x-api-key`, `x-goog-api-key`, `authorization`, and `azure-entra` for regular providers. Google providers default to `x-goog-api-key`; Anthropic providers default to `x-api-key`; OpenAI-compatible and OpenAI Responses providers default to `authorization`. `authorization` sends `Authorization: Bearer <apiKey>`. Without the Azure catalog preset, `azure-entra` uses Azure Identity's `DefaultAzureCredential` with the `https://cognitiveservices.azure.com/.default` scope, sends the resulting bearer token, and does not require `apiKey`. For an Azure OpenAI v1 endpoint, use a provider such as `{ "type": "openai-compatible", "baseUrl": "https://<resource-name>.openai.azure.com/openai", "authType": "azure-entra" }`. Authenticate locally with `az login`, use a managed identity in Azure, or set the standard `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET` environment variables. `oauth2` is reserved for the built-in `codex` and `xai` providers, configured automatically by `auth login --provider codex` and `auth login --provider xai`, respectively.
  - **Azure via models.dev**. Choose **Custom provider → Azure** and enter your resource URL, e.g. `https://my-resource.openai.azure.com/openai`. The preset sets `modelsDevProviderId` to `azure`. It uses the gateway host’s Microsoft Entra identity with scope `https://ai.azure.com/.default`. Set the model ID to your Azure deployment name. An explicit per-model type takes precedence over the catalog protocol. Unrecognized deployment names use the provider default.
  - `accountId` identifies the active account for the built-in `codex` and `xai` providers. CLI and desktop account switching update it automatically.
  - `accountStrategy` selects the routing strategy for saved OAuth accounts under `providers.github-copilot`, `providers.codex`, or `providers.xai`. `"default"` uses the manually selected account. To distribute sessions, add `"accountStrategy": "session-balanced"` to the provider's config after signing in. The gateway uses the root session ID when available and the session affinity ID otherwise. Requests that carry neither use the manually selected account. For GitHub Copilot, a startup flag or environment token still takes precedence.
  - `"client-key-balanced"` is available for both `accountStrategy` and `apiKeyStrategy`. Sessions that authenticate with the same gateway API key prefer the same upstream OAuth account or API key. The gateway uses session routing when no gateway key is supplied.
  - Explicit upstream quota errors cool down the affected credential until the reported reset time or the next retry window. Known model or service-tier limits are applied to that scope. New OAuth bindings and API-key routing pools skip credentials in quota cooldown. Existing OAuth sessions keep their binding. When every candidate is cooling down, the gateway returns `429` with a `Retry-After` header. Quota cooldowns use local SQLite by default. Set `COPILOT_API_REDIS_URL` on each replica to share cooldowns through Redis.
  - Session-balanced account bindings are stored by provider, gateway key ID, and session ID. They use SQLite by default and PostgreSQL when [PostgreSQL usage storage](cluster.md#migration) is enabled. Restarting the gateway or adding an account preserves existing bindings. If the bound account is unavailable, sign in to it again or start a new session. Usage events expose the original root ID in `root_session_id` when the client supplies one.
  - `pricingCurrency` (optional): Currency for explicitly configured token prices, for example `USD` or `CNY`. Quick providers default to `CNY` for DashScope and DeepSeek, and `USD` for Codex, xAI, Kimi, OpenCode Go, and OpenRouter. Catalog prices from models.dev always use USD. Costs are grouped by currency and are not exchange-rate converted.
  - `models` (optional): Per-model configuration map. Each key is a model ID (matching the model name in requests), and the value is:
    - `temperature` (optional): Default temperature value used when the request does not specify one.
    - `topP` (optional): Default top_p value used when the request does not specify one.
    - `topK` (optional): Default top_k value used when the request does not specify one.
    - `extraBody` (optional): Dynamic fields merged into the upstream request body for that model. Request body fields with the same name take precedence. OpenAI-compatible providers can use this for fields such as `enable_thinking`, `preserve_thinking`, `reasoning_effort`. `thinking_budget` is a special OpenAI-compatible provider override: when configured in `extraBody`, it is forced after Anthropic `thinking.budget_tokens` translation and overrides the request-derived budget. For providers whose name is `dashscope` or whose `baseUrl` contains `aliyuncs.com`, the request-derived `thinking_budget` (from Anthropic `thinking.budget_tokens`) is forwarded upstream; for other OpenAI-compatible providers the request-derived `thinking_budget` is stripped, while an `extraBody` `thinking_budget` is still honored. For DashScope providers, `preserve_thinking` defaults to `true` when not explicitly set in `extraBody` or the request body.
    - `pricing` (optional): Per-model token prices, in the provider `pricingCurrency`, per 1M tokens. Supported fields are `input`, `output`, `cachedInput` (implicit cache read), `explicitCachedInput` (explicit cache read), and `cacheCreationInput`. Use `tiers` with `maxInputTokens` for input-size tiered pricing. Add `offPeak` for off-peak prices and `peakWindows` for peak hours: each entry takes UTC minutes `startMinuteUtc` (inclusive), `endMinuteUtc` (exclusive), and optional ISO `weekdays` (1 = Monday, 7 = Sunday). Without `peakWindows`, off-peak prices do not apply. Omitted prices use the matching models.dev catalog.
    - `contextCache` (optional) controls explicit context caching for Alibaba Cloud Model Studio (DashScope). It defaults to `true` when the provider name is `dashscope` or `baseUrl` contains `aliyuncs.com`. Other OpenAI-compatible providers default to `false`. When enabled, the gateway adds `cache_control: { "type": "ephemeral" }` only if the upstream model name contains `qwen` (case-insensitive) and has no `/`. It skips empty content and marks the first 2 `system` messages and the last message across the `user`, `assistant`, and `tool` roles, for a total of up to 3 content blocks. For each selected message, the gateway converts string `content` to an array of text parts and marks only the last part of the array. Set this to `false` if the model already supports implicit caching or the upstream rejects this field. Set it to `true` for other providers that support the field. This setting applies to both `/v1/messages` and `/v1/chat/completions`.
    - `supportPdf` (optional): Overrides PDF/document support for OpenCode discovery and Messages-to-Chat-Completions translation. When omitted, support comes from `pdf` in the matching models.dev model's `modalities.input` (using `modelsDevProviderId` when configured), Copilot's live `application/pdf` media type, or the `codex` provider default; otherwise it is `false`. Set it to `true` to send documents as file parts, or `false` to convert them to a text notice even when the catalog supports PDF.
    - `toolContentSupportType` (optional): Tool result content capabilities for that model, as an array of `array`, `image`, and `pdf`. Provider routes default to string-only tool content when omitted. When PDF support is enabled but this list does not include `pdf`, file parts in tool results are moved to user role messages. The Copilot main flow uses the same string-only default, because some Copilot models do not support array or image tool content either.
    - `type` (optional): Per-model override of the provider protocol type. Supports `anthropic`, `openai-compatible`, `openai-responses`, and `google`. When set, the provider's `/v1/messages` route uses this model's type instead of the provider-level type for request routing, auth header resolution, and upstream endpoint selection. This is useful for providers like OpenCode Go whose upstream supports both OpenAI-compatible and Anthropic Messages APIs for different models. When the type is overridden, the auth header is resolved from the overridden type's default (Anthropic defaults to `x-api-key`; OpenAI-compatible/Responses default to `authorization`). Providers configured with `azure-entra` keep their Entra bearer credential instead of falling back to the overridden type's default.
    - `contextWindow` (optional): Context window token limit advertised when this model is merged into the Codex-UA model catalog; for example, `1000000` declares a 1M-token context window. Missing configured values use discovered metadata, the models.dev catalog, then `256000`.
    - `maxOutputTokens` (optional): Maximum output token limit advertised in the Codex-UA model catalog. Missing configured values use discovered metadata, models.dev `limit.output`, then `32000`. Responses requests adapted through Messages use this setting, the catalog limit, or `32000` when `max_output_tokens` is omitted or null; Copilot uses its advertised model limit. Catalog lookup prioritizes `modelsDevProviderId`, otherwise the provider name and official URL. Explicit request values take priority.
    - `inputModalities` (optional): Supported Codex input types. Use `["text", "image"]` for a model that accepts both text and images. Missing configured values use discovered metadata or the models.dev catalog. GPT models continue to use the native Codex catalog or discovered metadata.
    - `reasoningEfforts` (optional): Reasoning levels advertised for Codex. Missing configured and discovered values use the models.dev catalog before falling back to `["high", "xhigh", "max", "ultra"]`. Provider Responses requests with an unsupported effort are normalized to a supported level when these capabilities are known.
    - `defaultReasoningEffort` (optional): Default Codex reasoning level. When not configured, use `max` if available, otherwise the first supported level. Synthetic Codex models always enable parallel tool calls.
    - `reasoningField` (optional): Assistant thinking field sent upstream on OpenAI-compatible `/v1/messages` requests. Supports `reasoning` and `reasoning_content`; defaults to `reasoning_content`. Use `reasoning` for OpenRouter-style models. OpenCode Go Hy models released before 2026-11-01 use `reasoning` according to their models.dev `release_date`; newer models such as `hy4` use the default `reasoning_content`. Explicit `interleaved.field: "reasoning_content"` metadata takes precedence over the date-based fallback.

### Model mappings and helper requests

- **modelMappings:** Exact `sourceModel -> target` rewrites shared by top-level `POST /v1/messages`, `POST /v1/messages/count_tokens`, `POST /v1/responses`, `POST /v1/chat/completions`, `POST /v1beta/models/{model}:generateContent`, `POST /v1beta/models/{model}:streamGenerateContent`, `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/videos/generations`, and `POST /v1/alpha/search` requests. Defaults are `codex-auto-review -> codex/codex-auto-review` and `gpt-reserve -> codex/gpt-reserve`. Missing defaults are merged even when the field is omitted, empty, or contains other models. User entries take priority for the same source model, and startup and mapping saves persist the merged result to `config.json`. To disable a default rewrite, map its source to itself, for example `"gpt-reserve": "gpt-reserve"`. Each source must be a non-empty string, and each target can be either a single non-empty string or a non-empty ordered array of target strings (duplicates are removed, and a 1-element array collapses to a string). Targets can be regular model IDs or `provider/model` aliases such as `dashscope/qwen3.6-plus`, and the rewrite happens before provider alias parsing. These mappings are not split per interface. The admin endpoints `GET/POST /admin/config/model-mappings` read and update only this field.

  Set `"listedModelMappings": ["team-fast"]` to publish the alias `team-fast` in model catalogs when its target can be discovered. Use the **Show in model lists** checkbox next to each alias in **Model mappings** to edit this list. Mapping aliases are hidden by default, including aliases configured before this setting was added. Requests by ID still use the mapping. A model already in a catalog under the same ID uses its original visibility rules.

  When mapped to an array of targets, top-level generation routes (`POST /v1/messages`, `POST /v1/responses`, `POST /v1/chat/completions`, and `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent`) use the alias's optional `modelMappingStrategies` entry. The default `"failover"` follows the configured order. `"session-balanced"` uses a stable session hash to distribute sessions among healthy targets, preferring the root session ID when present. Requests without a session ID use the configured order.

  Set the strategy in the Desktop or Web Console advanced configuration JSON, or edit `config.json` directly. Use the same alias in both fields.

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

  Both strategies filter targets by the client API key's `allowedModels` and quota first, place healthy targets ahead of cooling targets, and share a budget of 3 attempts across models and keys, including the initial attempt. When a backup model is available, the gateway reserves one attempt for it. For example, if two keys fail on the primary model, the third attempt uses the backup model. If a target fails before response streaming begins with a retryable error (`429`/`402`, `401`/`403`, `5xx`, headers timeout, network error, or early WebSocket error), the gateway puts that target in cooldown, tries the next healthy target, and pins active sessions to the last healthy target for 5 minutes. Single-target endpoints (`POST /v1/messages/count_tokens`, `POST /v1/images/*`, `POST /v1/videos/generations`, and `POST /v1/alpha/search`) use the first configured target without cross-model fallback.

  **Response headers (`X-Upstream-Provider`, `X-Upstream-Model`):** Top-level `POST /v1/messages`, `POST /v1/responses`, `POST /v1/chat/completions`, and `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` responses include `X-Upstream-Provider` and `X-Upstream-Model` to report the actual upstream provider and model that served the request (exposed via CORS; non-ASCII values are URL-encoded). These headers are not added on provider-prefixed routes (such as `/:provider/v1/*`), `/v1/messages/count_tokens`, `/v1/images/*`, `/v1/videos/*`, or `/v1/alpha/search`.

  For images, map the model sent by the client, for example:

  ```json
  {
    "modelMappings": {
      "gpt-image-2": "xai/grok-imagine-image-2.0"
    }
  }
  ```

  This maps both image operations. Use separate client aliases when generation and editing need different targets. Requests without a model keep automatic provider selection. The retired `imageGenerationModel` and `imageEditModel` keys are ignored; replace them with model mappings or explicit provider/model requests.

- **extraPrompts:** Map of `model -> prompt` appended to the first system prompt when translating Anthropic-style requests to Responses API. Use this to inject guardrails or guidance per model. For GPT-5.3+ models (e.g. `gpt-5.3-codex`, `gpt-5.4`, `gpt-5.5`), a built-in commentary prompt is used as fallback when not explicitly configured. The built-in prompts enable phase-aware commentary, which lets the model emit a short user-facing progress update before tools or deeper reasoning.

- **smallModels:** Per-provider model IDs for Codex task-title `/v1/responses` requests. `codex` and `copilot` default to `gpt-6-luna`; other providers switch only when named explicitly (e.g. `smallModels.dashscope`). Use a model supported by that provider; an empty string disables switching. The request must have matching user `input_text` in one of its last two input items. `copilot` also controls tool-less Claude Code warmups for non-token-based-billing accounts. The old `smallModel` key is ignored.

- **showSingleProviderModelSuffix:** Defaults to `true`, preserving the `(<provider>)` suffix on aggregated model display names across clients. Set it to `false` (or toggle **Show single-provider model suffix** in Desktop/Web Console **Advanced config → Model rules**) to omit the provider suffix when the gateway has only one active, effectively configured provider. Active providers are counted at the gateway level rather than after per-client `agentsModels` or API-key `allowedModels` filtering, so display names stay consistent across clients and do not change on upstream model-list failures. Multi-provider gateways, model IDs, routing, mapped aliases, provider-scoped `/:provider/v1/models` endpoints, and Codex catalog behavior remain unchanged.

- **claudeAutoModel:** Model used for Claude Code background security-monitor requests on `/v1/messages` and provider message routes. A request is treated as a security-monitor request when it carries no tools, sets `stop_sequences` to `["</block>"]`, and contains a system text block starting with `You are a security monitor for autonomous AI coding agents.`; its model is then replaced with this value. Explicit user configuration applies to both route types and takes priority. When unset, only top-level `/v1/messages` requests use dynamic defaults: `codex-auto-review` if the `codex` provider is enabled, otherwise `gpt-6-luna` only if `github-copilot` is enabled and both its GitHub and Copilot tokens are loaded in the runtime (Copilot defaults to enabled when its switch is omitted). Codex takes priority; no override applies when neither default condition is met. Copilot without authorization never triggers the default switch. An explicit empty string disables the override. Defaults follow provider configuration and Copilot credential readiness dynamically without being saved to `claudeAutoModel`. Top-level requests apply `modelMappings` to the selected model, routing `codex-auto-review` to `codex/codex-auto-review` by default; a `provider/model` alias is forwarded into that provider's Messages API. Provider message routes such as `/dashscope/v1/messages` use only an explicitly configured, non-empty `claudeAutoModel`; when unset, they keep the requested model. When an explicit value is applied, these routes keep their current provider and use that value directly without applying `modelMappings`.

- **claudeSafeguardsModel** overrides the reviewer when the client requests server-side tool review on either Messages route. A bare model ID uses GitHub Copilot. Use `provider/model` to explicitly select another provider. If the override is unset, the gateway uses the `smallModels` entry for the provider that actually handled the main request after mapping and failover (`copilot` for GitHub Copilot). Small model IDs are local to that provider, including vendor namespaces. An explicit empty string disables gateway review. When review is disabled or there is no small model to use as a fallback, the gateway returns `unsupported`. The selected reviewer receives current tool calls, permission metadata, user text, and excerpts of historical evidence. Anthropic's own Messages endpoint still handles its native safeguards.

  Gateway reviewers must support structured output with JSON Schema. This includes the default `smallModels` entry and any fallback reviewers. If the upstream rejects the format and no other reviewer is available, the gateway reports `unavailable` for the affected tool calls.

### Context and token counting

- **opencodeModelContextWindow:** Token ceiling for `limit.context` and an existing `limit.input` in the OpenCode model catalog (`GET /v1/models` with an OpenCode User-Agent). Defaults to `400000`; each value above the ceiling is reduced to it, while smaller values and a missing input limit stay unchanged. Does not change `limit.output`, upstream limits, or other clients' catalogs. Positive numeric values are rounded down to an integer; missing, invalid, zero, or negative values fall back to the default. Normalization applies when reading the setting, without rewriting its stored value.

- **contextManagement:** Controls whether the proxy adds Responses API `context_management` compaction instructions. `messages` applies when Anthropic-style `/v1/messages` requests are translated to Responses API, including `openai-responses` provider message routes, and defaults to `true`. `responses` applies to native `/v1/responses` traffic, including `provider/model` aliases and the built-in `codex` provider, and defaults to `false`. Enable `responses` only after checking that your client supports context management compaction. When enabled, the request includes `context_management` in the body and keeps only the latest compaction carrier on follow-up turns. The proxy only adds context management and compacts history for `gpt-*` models; both configuration switches have no effect on non-GPT models such as Grok. **Note:** Context management is also forcibly disabled for GPT-5.6 and above models (e.g. `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`) because enabling it breaks prompt cache hits on those models. These overrides take precedence over the `contextManagement` and `modelResponsesApiCompactThresholds` settings.

- **modelResponsesApiCompactThresholds:** Per-model Responses API `compact_threshold` overrides used when the proxy adds `context_management`. These values take precedence over the fallback threshold from `resolveResponsesCompactThreshold` (`max_prompt_tokens * ratio`, or the default fallback). Defaults set `gpt-5.4` and `gpt-5.5` to `217600` (`272000 * 0.8`). Models not listed continue to use the normal fallback logic.

- **claudeTokenMultiplier:** Multiplier applied to the fallback GPT-tokenizer estimate for Claude `/v1/messages/count_tokens` requests. Defaults to `1.15`. Increase it if your client is still compacting too late. This setting is only used when the proxy is estimating Claude tokens locally; if `anthropicApiKey` is configured and Anthropic token counting succeeds, the exact Anthropic count is returned instead.

- **anthropicApiKey:** Anthropic API key used to forward Claude `/v1/messages/count_tokens` requests to Anthropic's real token counting endpoint, which returns exact counts instead of GPT tokenizer estimates. Can also be set via the `ANTHROPIC_API_KEY` environment variable. If not set, or if the upstream call fails, token counting falls back to local GPT tokenizer estimation controlled by `claudeTokenMultiplier`.

### Protocols, reasoning, and connections

- **modelReasoningEfforts:** Per-model fallback reasoning effort for `/v1/messages` requests. It is used only when the request does not provide `output_config.effort`.
  - **Priority:** request `output_config.effort` > `modelReasoningEfforts[model]` > built-in default (`xhigh` for GPT-5.3+ models, otherwise `high`).
  - **Forwarding:** the resolved value remains `output_config.effort` for the Copilot native Messages API and becomes `reasoning.effort` when translated to the Responses API.
  - **Configuration values:** `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

- **noEncryptedOutputModels:** Copilot model IDs for which the gateway removes `output.encrypted_content` from Responses request `include`. Defaults to `[]`; an empty or omitted list leaves the field unchanged for all models. Entries match the final upstream model ID exactly after model mapping, for both HTTP and WebSocket requests. Other include values, including `reasoning.encrypted_content`, are preserved. This setting applies only to GitHub Copilot, not the built-in `codex` or third-party providers.

- **useMessagesApi:** When `true`, models that advertise Copilot's native `/v1/messages` endpoint use the Messages API. If Messages is disabled or unavailable for the selected model, the gateway uses Responses when that model advertises a Responses endpoint, then falls back to Chat Completions when supported. Set this to `false` to skip native Messages routing. Defaults to `true`.

- **`useCopilotChatImageUploads`** defaults to `false`. Enable **Upload Copilot chat images** in the desktop app under **Advanced configuration → Request settings** to upload supported Base64 images (up to 15 MiB decoded per image) from the latest user turn (all `user` messages after the last `assistant` message, including parallel tool-result images moved to `user` messages) to GitHub for Copilot Chat Completions, regardless of request size. Successful uploads are sent as attachment URLs, and earlier turns reuse same-account cached attachment URLs across follow-up turns or stay inline on a cache miss. Supports GitHub.com Copilot hosts (including OpenCode OAuth mode) and dedicated `.ghe.com` tenants (`uploads.<tenant>.ghe.com`) when signed in with a GitHub OAuth token (`gho_*`); legacy GitHub App tokens (`ghu_*`) fall back to inline images until re-authenticated, and custom upstreams or non-`.ghe.com` enterprise hosts still send images inline.

- **`useCopilotResponsesImageUploads`** defaults to `false`. Enable **Upload Copilot Responses images** in the desktop app under **Advanced configuration → Request settings** to upload supported Base64 images (up to 15 MiB decoded per image) from the latest user turn, including subsequent tool results. Uploaded tool images are sent as user-role attachments while their tool results are preserved. Earlier images reuse cached URLs across turns and WebSocket reconnects, or stay inline on a cache miss. Uses the same GitHub OAuth token (`gho_*`), host support, attachment cache, and inline fallback rules as `useCopilotChatImageUploads`. The attachment cache uses SQLite by default and is shared through [PostgreSQL usage storage](cluster.md#migration) when enabled.

- **`responsesImageSoftLimit`** Positive integer, default `45`. The gateway rejects ordinary GitHub Copilot Responses requests when the input image count reaches this value, including earlier turns and tool outputs. Set it to `52` to allow up to 51 images locally. Requests ending in `compaction_trigger` are exempt. Upstream limits still apply.

- **useResponsesApiWebSocket:** When `true`, Copilot Responses requests use WebSocket for models that advertise `ws:/responses`; models that advertise only `/responses` use HTTP. Streamed Responses requests for the built-in `codex` provider use WebSocket whenever this setting is enabled, while non-streaming Codex requests always use HTTP. Set this to `false` to make Copilot use HTTP `/responses` where the selected model advertises it and to send streamed Codex Responses requests over HTTP. A Copilot request ending in `compaction_trigger` can fall back to HTTP before any WebSocket message is sent if the prepared message exceeds 16 MiB, the model supports HTTP, and the full body is at most 32 MiB. Defaults to `true`. If a proxy, VPN, or network blocks or destabilizes WebSocket traffic, disable this setting or switch networks.

- **`upstreamTransport.codexCatalogTimeoutMs`** limits how long the gateway waits for the upstream Codex model catalog. On timeout, it uses a matching cached catalog or the bundled catalog. Keep this below the client's 5000 ms deadline to allow time to return the result.

- **upstreamTransport:** Positive integer lifecycle, buffering, and decompression limits for the upstream chat completions, responses, and messages transports. Invalid, zero, or negative values fall back to the defaults shown above. `headersTimeoutMs` covers connection setup through receipt of HTTP response headers; it is not a total generation deadline. `streamInactivityTimeoutMs` is reset by every HTTP body chunk or WebSocket message, allowing long generations to continue while they remain active. `websocketOpenTimeoutMs` limits the WebSocket handshake, while `websocketPoolIdleTimeoutMs` controls only completed, reusable pooled sockets. Pooled sockets are also retired after 55 minutes, because Responses WebSocket servers close connections at 60 minutes; the next request opens a new connection. The byte and message limits bound queued WebSocket events; exceeding either limit fails that stream and invalidates its socket rather than dropping or reordering events. `zstdMaxOutputBytes` caps the decompressed size (in bytes, default `67108864` / 64 MiB) accepted for `Content-Encoding: zstd` `/responses` requests; payloads exceeding it are rejected with HTTP `400`.

  On upgrade, a `websocketPoolIdleTimeoutMs` value already saved in `config.json` takes priority. If your config contains the old default of `60000`, set it to `270000` to keep idle connections for up to 4 minutes 30 seconds.

### Web search

- **useResponsesApiWebSearch:** Applies only to GitHub Copilot. By default (`true`), the gateway forwards tools with `type: "web_search"` in Responses API requests to GitHub Copilot. Set to `false` to remove these tools before forwarding the request. This setting does not affect Codex, xAI, or other providers.

- **alphaSearchCodexPriority:** Defaults to `true`. Top-level alpha-search requests prefer the Codex alpha-search endpoint because it does not consume provider quota. If Codex is unavailable, or this setting is `false`, requests with a `provider/model` alias other than `codex/model` use that provider's `/v1/responses` endpoint, and requests without a provider prefix use GitHub Copilot Responses web search. The built-in `deepseek` provider uses its native Alpha Search endpoint instead when its base URL is the official `https://api.deepseek.com` (including `/anthropic` and optional `/v1` suffixes); custom addresses keep the existing routing. `/deepseek/v1/alpha/search` selects DeepSeek directly. The adapter recognizes every current Codex search command; unsupported `image_query` and `screenshot` operations return successful no-retry tool output.

- **alphaSearchModel:** Search model used when a Messages-backed Responses Lite model cannot run web search directly. Defaults to `gpt-6-luna`; it may be a regular Copilot model, an `openai-responses` `provider/model` alias, or a `deepseek/model` alias using the official base URL and native Alpha Search. Set it to an empty string to disable this redirect, in which case alpha-search requests for those models return an invalid-request error.

- **messageApiWebSearchModel:** Global fallback model used when a top-level Copilot `/v1/messages` request contains only the server-side `web_search` tool. Defaults to `gpt-6-luna`. If the value is a `provider/model` alias, the request is routed into that provider's Messages API path with the provider prefix stripped. For Copilot GPT models, web search runs through `/responses`. Mixed `web_search` plus custom tools are not supported and the server-side `web_search` tool is stripped.

### Usage history

- **tokenUsageRetentionDays:** How many days of rows to keep in `token_usage_events`. Omit the field to keep every row. A positive integer deletes rows older than that many days when the gateway starts and once a day after that. Zero, negative, and non-integer values are ignored and nothing is deleted.

- **requestTrace** Defaults to {"mode":"all","retentionDays":7}. Use errors for failures, cancellations and retries, or off to disable recording. Open an event or Request history in Token usage to search by exact Trace ID and export redacted JSON. Traces store routing, account fingerprints, timings and error categories without prompts, answers or raw errors. Retention requires a positive number of whole days. Cleanup runs at startup and daily, independently of usage. For existing PostgreSQL clusters, rerun `bun scripts/cluster-postgres/migrate.ts` and grant the gateway role SELECT, INSERT and DELETE on `copilot_usage.request_traces`.

### Model catalogs and provider management

**Codex catalog responses** use a 1 MiB JSON budget for clients older than `0.166.0` and requests without a recognized version. Explicit provider selections take priority when the budget applies. Above 20 candidates, sources without `agentsModels` use the default exclusion list. Full export with `x-full-model-catalog: true` bypasses the size limit and default exclusions while respecting provider selections and the image-only model filter.

**Provider management:** Open the Providers tab before Advanced Config to enable/disable configured providers and edit the **Models shown in Coding Agent** selections, including while the service is stopped. The authorization screen also provides a management button. CLI commands are `copilot-api provider enable <name>` and `copilot-api provider disable <name>`; both support `--api-home`. The `enabled` switch controls provider routing for all clients; `agentsModels` filters Codex, Claude Code, DeepSeek, and OpenCode discovery with the image-model rules described above. Disabling preserves credentials and model settings. The builtin GitHub Copilot provider uses `providers["github-copilot"]` as a control entry for `enabled`, `agentsModels`, and `accountStrategy`. It needs no URL, API key, or type. Missing entries preserve the legacy enabled behavior and existing GitHub authentication. Use `copilot-api provider disable github-copilot` or `copilot-api provider enable github-copilot`, then restart the gateway. Disabling skips Copilot startup and hides its models from every client; requests to Copilot are rejected while other enabled providers continue to work.

**Add a custom model:** In Desktop or Web Console, choose **Providers → Models & routing → Add custom model**. For DashScope, DeepSeek, Kimi, OpenRouter, xAI and custom providers linked to models.dev, enter the upstream ID without the gateway prefix and at least one model field. Pricing is optional where supported. Choose **Add to draft**, then **Save**. A model can appear before models.dev lists it. Only the fields you enter override existing settings. In Selected models mode, also select the new ID to show it to coding agents.

**Providers → Custom models** lists local model settings, not price-only overrides. Edit a model to clear individual overrides; saved `extraBody` values stay hidden and new keys merge at the top level. Removing a model also removes its local price, not the upstream model. Review the selection and choose **Save** to apply changes.

![Provider management](../../screenshots/provider-management.png)

After editing the file manually, restart the server or call `/admin/config/reload`. Desktop's **Save and apply** refreshes a running service; saves while stopped take effect at the next start.


### Codex Multi-Agent compatibility

`codexMultiAgentV1` defaults to `false`: synthesized Codex models advertise `multi_agent_version: "v2"`. Set it to `true` to advertise `"v1"`, including upstream models and aliases that would otherwise advertise V2. Existing upstream V1 or unset capabilities remain unchanged. Only the boolean `true` enables V1; missing or invalid values fall back to V2.

V1 uses plain-text task/message arguments and can improve compatibility with upstream providers that do not support encrypted Multi-Agent messages. This setting does not remove encrypted content from requests. Enable it in Desktop **Advanced config → Request settings → Codex Multi-Agent V1**, or edit `config.json` and restart the gateway.

After applying the gateway configuration, refresh the remote model catalog (or regenerate your local `model_catalog.json`) and start a **new Codex session**. Once Codex selects a session's Multi-Agent version, later catalog refreshes do not switch it. Resuming prioritizes the recorded session version. This setting does not convert existing encrypted history or repair encrypted arguments already stored in an old session.

Explicit Codex CLI feature overrides may take precedence over both the recorded session version and model catalog metadata.

If you use different models for the parent and its subagents in V1, consider adding the following guidance to `AGENTS.md` to avoid [unexpected model changes on resume](https://github.com/openai/codex/issues/36433).

```markdown
# Subagent Model Preservation

- Keep completed subagents open if follow-up work is expected.
- Use `send_input` to continue work with existing subagents.
- Avoid `resume_agent` for closed subagents, as it may silently inherit the parent agent's model and reasoning effort.
- If a subagent has been closed, use `spawn_agent` with its original model and reasoning effort explicitly specified.
- Close subagents when no further work is expected.
```

### Desktop configuration editor

Open **Advanced config** to edit `config.json` through grouped visual fields or the full JSON editor. Both modes share one draft; switching main tabs preserves unsaved edits. The displayed file path follows the active `--api-home` / `COPILOT_API_HOME` setting.

- Use **Reset to default** to remove an explicit override whose value differs from the default. A stored value that already equals the default is shown as **Default value**, has no reset control, and is kept by **Reset group to defaults**. Group resets preserve secret fields; remove those explicitly when needed. Clearing a numeric field inherits its default unless the saved value is already that default. Empty strings retain their documented disable/default-route meaning; clearing a custom Claude auto model disables that replacement.
- JSON is masked and read-only until **Show sensitive values and edit** is enabled. Change previews also mask credentials.
- Saves validate known fields, preserve extension fields, and reject changes if the file was edited externally. With no unsaved edits, returning to this tab reads the latest file. After a conflict, **Reload and keep changes** merges independent edits; overlapping fields require choosing draft or file values before saving. **Reload and discard changes** discards the draft explicitly.
- Unchanged legacy values that the service already normalizes, such as empty API key entries or an invalid context limit, show a warning without blocking unrelated edits. New invalid values remain blocked. Saving rewrites the entire JSON file with two-space indentation and a trailing newline.
- While running, **Save and apply** refreshes the service. A refresh failure is reported separately from the successful save and can be retried with **Retry apply**. While stopped, saving takes effect on the next start.
- Manage providers in the Providers tab and client keys in the adjacent API Keys tab. Client key management in Desktop and Web Console supports 20, 50 or 100 keys per page and case-insensitive name search. Usage is refreshed for the visible page, and the list returns only masked key previews. Edit and Copy load an individual key on demand. Desktop runtime, proxy, and appearance preferences remain in `desktop-config.json`.

![Desktop configuration editor](../../screenshots/desktop-config-editor.png)

## Google Gemini upstream

Configure a Google API key through `copilot-api auth login --provider custom` (select Google from models.dev or enter `type: google` manually), the desktop custom-provider form, or `config.json`:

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

Send Anthropic Messages requests to `/google/v1/messages` with `model: "gemini-4-neon"`, or `/v1/messages` with `model: "google/gemini-4-neon"`. The gateway translates text, system prompts, base64 images/PDFs, function calls/results, structured output, sampling, and thinking settings. Both JSON and SSE responses return Anthropic Messages shapes. Native Google model lists are normalized for gateway model discovery, and `/v1/responses` can use the existing Messages adapter. `/v1/chat/completions` is not exposed for Google providers; `count_tokens` continues to use the local estimate.

Google thought signatures are preserved in opaque Anthropic thinking-block signatures, including signature-only blocks associated with text or tool calls. Clients must retain those blocks in assistant history for subsequent tool-result requests. Cache-read input and thinking output tokens are included in usage accounting. Anthropic `cache_control` markers are not sent to Google; Gemini 4 Neon supports implicit caching only. On models that support explicit caching, select an existing cache with `models.<id>.extraBody.cachedContent`. Google-specific defaults can be placed under `extraBody.generationConfig`; translated request fields take precedence.

The examples use [`gemini-4-neon`](https://aistudio.google.com/docs/models/gemini-4-neon), which uses `thinkingLevel: LOW / MEDIUM / HIGH`; `MINIMAL` and native `thinkingBudget` are not emitted. Later Gemini major/minor versions follow the same level-based translation, while unrecognized IDs keep upstream thinking defaults.

Thinking controls apply even when a Responses client sends only `reasoning.effort` (translated to `output_config.effort`). Precedence is explicit `thinking: disabled`, then an explicit Anthropic `thinking.budget_tokens`, then effort. `disabled` hides thought summaries and selects `LOW`; it does not turn the model's reasoning off. Effort `low`/`medium` maps to `LOW`/`MEDIUM`, and `high`/`xhigh`/`max` maps to `HIGH`.

Anthropic budget conversion is gateway policy: budgets up to 2,048 map to `LOW`, up to 8,192 to `MEDIUM`, and larger budgets to `HIGH`; `-1` leaves the upstream dynamic default. These levels do not guarantee a particular token count. See [Google thinking controls](https://ai.google.dev/gemini-api/docs/generate-content/thinking).

Multimodal tool results use stable, unique `inlineData.displayName` values and matching `$ref` entries in the function response. See [Google multimodal function responses](https://ai.google.dev/gemini-api/docs/generate-content/function-calling#multimodal).

### Gateway key policies and quotas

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

- Legacy `auth.apiKeys` is imported only when the new field is absent and remains in JSON for reference. Once the new field exists, old values never participate in authentication or CLI/Desktop management. An empty new list never reimports old keys.
- Keep `id` stable when renaming or rotating `key`; it owns usage history and quota counters. CLI and Desktop generate IDs. Expiration uses an ISO date string.
- Quota periods are `day`, `month`, and `lifetime`. Calendar periods use the gateway's local timezone; Desktop displays the next reset. Quota `currency` defaults to `USD` and also supports built-in `CNY`, `EUR`, `JPY`, or any custom 3-letter ISO currency configured in top-level `exchangeRates` (units per 1 USD, range `0.01`–`100000`; built-in defaults: `CNY: 6.7`, `EUR: 0.92`, `JPY: 150`), covering text, native Alpha Search, images, and completed video results. `exchangeRates` is shared across API key limits, provider pricing, and the OpenCode model catalog; changing rates applies to new requests and current quota calculations without rewriting historical SQLite records. For text requests, only OpenRouter and xAI prefer reported costs (including zero) and fall back to local estimates when absent. GitHub Copilot uses AIU conversion. Other providers, including OpenCode Go, ignore upstream `cost` and use configured or catalog prices. Capped keys cannot call models without supported pricing or a known reported-cost source. Video results must be queried with the creating key; repeated queries do not charge twice.
- Optional `rateLimit` enforces limits (in memory by default) per API key across inference `POST` routes (excluding `count_tokens` and read-only `GET` endpoints): `rpm` (requests per 60-second sliding window), `tpm` (total tokens per 60-second sliding window, settled from reported usage), and `maxConcurrency` (active in-flight requests, held until SSE streams finish or disconnect). Rejections return `429` with `Retry-After`, `X-RateLimit-Source: gateway`, and `X-RateLimit-*` headers.
- On the [native cluster edition](docker.md#cluster-edition), set `COPILOT_API_REDIS_URL` to the same private Redis database (`redis://` or `rediss://`) and use identical Client API key IDs and policies. The database must be dedicated to that deployment, use `noeviction`, and have enough memory. Unset it to retain the single-process default (including Node/Electron); restart to change backends. Counters do not migrate between backends.
- For rate limiting, Redis shares the 60-second RPM/TPM windows and active request leases, not spending budgets, SQLite history, authentication or WebSocket connections. New limited requests fail closed with HTTP 503 if Redis is unavailable. Active streams are cancelled when renewal fails; crashed processes' leases expire in 60 seconds. These are operational limits, not exact billing: usage reported during a Redis outage can be lost. For Docker, bind-mount the Redis data directory to `/data` and use `redis-server --appendonly yes --appendfsync everysec --save ""` for AOF persistence; protect Redis with private networking and authentication. A Redis restart without persistence resets limits.
- Completed requests settle their actual usage. Exhausted keys receive `429` on subsequent requests. Already admitted concurrent or long-running requests still settle, so these are soft limits.
- Usage events remain in SQLite. Quota snapshots flush every five seconds and on orderly shutdown. Startup replays persisted events after the checkpoint; pruning usage history never restores quota.
- With isolation disabled, regular keys see all `/token-usage` data, including unattributed history. With `auth.isolateApiKeyUsage: true`, each key sees only its own records and cannot access subscription usage. Admin Key can read all data at `/admin/token-usage` or filter by `api_key_id`; `__unattributed__` selects historical and unauthenticated events. Old history is not assigned to a key without evidence.
