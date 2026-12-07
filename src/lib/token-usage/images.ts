import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { ImageJsonMetadataReader } from "~/lib/images/image-json-metadata"
import { requestContext } from "~/lib/http/request-context"
import { createProviderProxyResponse } from "~/lib/http/proxy-response"

import { createTokenUsageRecorder, type UsageTokens } from "./index"
import { xaiUsdTicksToCost } from "./pricing"
import { normalizeToken, type ImageTokenDetails } from "./store"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function token(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ?
      normalizeToken(value)
    : undefined
}

function tokenDetails(value: unknown): ImageTokenDetails | undefined {
  if (!isRecord(value)) return undefined
  return {
    image_tokens: token(value.image_tokens),
    text_tokens: token(value.text_tokens),
  }
}

export function normalizeImagesUsage(
  usage: unknown,
  provider: string,
): UsageTokens {
  if (!isRecord(usage)) return {}
  const inputDetails = tokenDetails(usage.input_tokens_details)
  const outputDetails = tokenDetails(usage.output_tokens_details)
  return {
    cost:
      (provider.toLowerCase() === "xai" ?
        xaiUsdTicksToCost(usage.cost_in_usd_ticks)
      : undefined)
      ?? ((
        typeof usage.cost === "number"
        && Number.isFinite(usage.cost)
        && usage.cost >= 0
      ) ?
        usage.cost
      : undefined),
    input_tokens:
      token(usage.input_tokens)
      ?? (inputDetails?.image_tokens ?? 0) + (inputDetails?.text_tokens ?? 0),
    input_tokens_details: inputDetails,
    output_tokens:
      token(usage.output_tokens)
      ?? (outputDetails?.image_tokens ?? 0) + (outputDetails?.text_tokens ?? 0),
    output_tokens_details: outputDetails,
    total_tokens: token(usage.total_tokens),
  }
}

/** Observes bytes as the client reads them; image data is never buffered here. */
export function observeImagesResponse(
  response: Response,
  options: {
    model: string
    operation: "generations" | "edits"
    providerConfig: ResolvedProviderConfig
    onMetadata: (metadata: Record<string, unknown>) => void
  },
): Response {
  if (!response.body) return createProviderProxyResponse(response)
  const context = requestContext.getStore()
  const provider = options.providerConfig
  const recordUsage = createTokenUsageRecorder({
    source: provider.name === GITHUB_COPILOT_PROVIDER ? "copilot" : "provider",
    endpoint:
      options.operation === "edits" ? "images_edits" : "images_generations",
    model: options.model,
    baseUrl: provider.baseUrl,
    modelsDevProviderId: provider.modelsDevProviderId,
    pricing: provider.models?.[options.model]?.pricing,
    pricingCurrency: provider.pricingCurrency,
    providerName: provider.name,
  })
  let usage: UsageTokens = {}
  let finished = false
  const decoder = new TextDecoder()
  const metadataReader = new ImageJsonMetadataReader((metadata) => {
    if (context) requestContext.run(context, () => options.onMetadata(metadata))
    else options.onMetadata(metadata)
    if (response.ok) {
      if (isRecord(metadata.usage)) {
        usage = {
          ...usage,
          ...normalizeImagesUsage(metadata.usage, provider.name),
        }
      }
      if (
        provider.name === GITHUB_COPILOT_PROVIDER
        && isRecord(metadata.copilot_usage)
      ) {
        const totalNanoAiu = token(metadata.copilot_usage.total_nano_aiu)
        if (totalNanoAiu !== undefined) usage.total_nano_aiu = totalNanoAiu
      }
    }
  })
  const finish = () => {
    if (finished) return
    finished = true
    if (context) requestContext.run(context, () => recordUsage(usage))
    else recordUsage(usage)
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          metadataReader.write(decoder.decode())
          finish()
          reader.releaseLock()
          controller.close()
        } else {
          metadataReader.write(decoder.decode(next.value, { stream: true }))
          controller.enqueue(next.value)
        }
      } catch (error) {
        finish()
        reader.releaseLock()
        controller.error(error)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason)
      reader.releaseLock()
    },
  })
  return createProviderProxyResponse(response, body)
}
