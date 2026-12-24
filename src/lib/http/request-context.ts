import { traceDispatch } from "./request-trace"
import { getExchangeRates } from "@copilot-api/runtime/config"
import { isApiKeyModelAllowed } from "@copilot-api/runtime/config/api-key-config"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import { getRawProviderConfig } from "@copilot-api/runtime/config/provider-config"
import { requestContext } from "@copilot-api/runtime/http/request-context-store"
import { getTokenUsagePricingCurrency } from "../token-usage/pricing"
import { resolveUsdRate } from "@copilot-api/core/currency"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"
import type { ResolvedProviderConfig } from "@copilot-api/core/types/config"
import type { TokenUsageEndpoint } from "@copilot-api/core/types/token-usage"

export {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
export type { RequestTiming } from "@copilot-api/core/types/token-usage"

const TRACE_ID_MAX_LENGTH = 64
const TRACE_ID_PATTERN = /^\w[\w.-]*$/

// Observe the final target at upstream dispatch, after mapping and overrides.
export function formatPluginActualModel(
  model: string,
  provider?: string | null,
): string {
  return !model || !provider || provider === "github-copilot" ?
      model
    : `${provider}/${model}`
}

export function getApiKeyModelAccessError(
  key: GatewayApiKeyConfig | undefined,
  model: string,
  provider?: string | ResolvedProviderConfig,
  endpoint?: TokenUsageEndpoint,
): HTTPError | null {
  if (!key) return null
  const name =
    (typeof provider === "string" ? provider : provider?.name)
    ?? "github-copilot"
  if (!isApiKeyModelAllowed(key, model, name)) {
    return new HTTPError(
      "Model is not allowed for this API key",
      Response.json(
        {
          error: {
            message: "Model is not allowed for this API key",
            type: "permission_error",
            code: "model_not_allowed",
          },
        },
        { status: 403 },
      ),
      { local: true },
    )
  }
  if (key.quota) {
    const config =
      typeof provider === "object" ? provider : getRawProviderConfig(name)
    const currency = getTokenUsagePricingCurrency({
      model,
      endpoint,
      providerName: name,
      source: name === "github-copilot" ? "copilot" : "provider",
      pricing: config?.models?.[model]?.pricing,
      pricingCurrency: config?.pricingCurrency,
      baseUrl: config?.baseUrl,
      modelsDevProviderId: config?.modelsDevProviderId,
    })
    if (resolveUsdRate(currency, getExchangeRates()) === undefined) {
      return new HTTPError(
        "Model pricing unavailable for this spending limit",
        Response.json(
          {
            error: {
              message:
                currency ?
                  `Model currency ${currency} cannot be converted to USD`
                : "Model has no supported pricing or reported-cost source",
              type: "permission_error",
              code: "model_pricing_unavailable",
            },
          },
          { status: 403 },
        ),
        { local: true },
      )
    }
  }
  return null
}

function assertModelAccess(
  model: string,
  provider?: string | ResolvedProviderConfig,
  endpoint?: TokenUsageEndpoint,
): void {
  const error = getApiKeyModelAccessError(
    requestContext.getStore()?.apiKey,
    model,
    provider,
    endpoint,
  )
  if (error) throw error
}

export function getRequestModelObserver() {
  const store = requestContext.getStore()
  return store?.modelObserver ?? store?.pluginRequest
}

// This check is mandatory even when the gateway has no plugin observer.
export function prepareUpstreamAttempt(
  model: string,
  provider?: string | ResolvedProviderConfig,
  endpoint?: TokenUsageEndpoint,
  transport?: "http" | "websocket",
): void {
  assertModelAccess(model, provider, endpoint)
  const name = typeof provider === "string" ? provider : provider?.name
  traceDispatch(model, name ?? "github-copilot", endpoint, transport)
  getRequestModelObserver()?.setActualModel(
    formatPluginActualModel(model, name),
  )
}

export function generateTraceId(): string {
  const timestamp = Date.now().toString(36)
  const random = Math.random().toString(36).slice(2, 8)
  return `${timestamp}-${random}`
}

export function resolveTraceId(traceId: string | null | undefined): string {
  const candidate = traceId?.trim()

  if (
    !candidate
    || candidate.length > TRACE_ID_MAX_LENGTH
    || !TRACE_ID_PATTERN.test(candidate)
  ) {
    return generateTraceId()
  }

  return candidate
}
