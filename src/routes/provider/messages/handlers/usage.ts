import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"

import { type ModelConfig } from "@copilot-api/runtime/config"

import {
  createProviderTokenUsageRecorder,
  type TokenUsageEndpoint,
} from "~/lib/token-usage"

export interface ProviderMessagesUsageOptions {
  baseUrl?: string
  modelConfig: ModelConfig | undefined
  modelsDevProviderId?: string
  payload: AnthropicMessagesPayload
  pricingCurrency: string | undefined
  provider: string
  usageEndpoint?: TokenUsageEndpoint
}

export function createUsageRecorderFromOptions(
  options: ProviderMessagesUsageOptions,
) {
  return createProviderMessagesUsageRecorder(
    options.payload,
    options.provider,
    options.modelConfig,
    options.pricingCurrency,
    options.usageEndpoint,
    options,
  )
}

export const createProviderMessagesUsageRecorder = (
  payload: AnthropicMessagesPayload,
  provider: string,
  modelConfig: ModelConfig | undefined,
  pricingCurrency: string | undefined,
  endpoint: TokenUsageEndpoint = "provider_messages",
  catalogRef?: {
    baseUrl?: string
    modelsDevProviderId?: string
  },
) =>
  createProviderTokenUsageRecorder({
    baseUrl: catalogRef?.baseUrl,
    endpoint,
    model: payload.model,
    modelsDevProviderId: catalogRef?.modelsDevProviderId,
    pricing: modelConfig?.pricing,
    pricingCurrency,
    providerName: provider,
  })
