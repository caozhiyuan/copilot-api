import {
  CODEX_BUILTIN_IMAGE_PRICING,
  hasBuiltinCodexImagePricing,
} from "@copilot-api/core/pricing"
import type {
  CalculatedTokenUsageCost,
  TokenUsageCostInput,
} from "@copilot-api/core/types/pricing"
import type { ImageTokenDetails } from "@copilot-api/core/types/token-usage"
import { normalizeToken } from "./normalize"

function splitTokens(
  total: number | null | undefined,
  details: ImageTokenDetails | undefined,
  defaultModality: "text" | "image",
): { image: number; text: number } {
  const tokens = normalizeToken(total)
  if (details?.image_tokens !== undefined) {
    const image = Math.min(tokens, normalizeToken(details.image_tokens))
    return { image, text: tokens - image }
  }
  if (details?.text_tokens !== undefined) {
    const text = Math.min(tokens, normalizeToken(details.text_tokens))
    return { image: tokens - text, text }
  }
  return defaultModality === "image" ?
      { image: tokens, text: 0 }
    : { image: 0, text: tokens }
}

export function hasBuiltinImagePricing(model: string): boolean {
  return hasBuiltinCodexImagePricing(model)
}

export function resolveBuiltinImageCost(
  input: TokenUsageCostInput,
): CalculatedTokenUsageCost | null {
  if (!hasBuiltinImagePricing(input.model)) return null

  const prompt = splitTokens(
    input.input_tokens,
    input.input_tokens_details,
    "text",
  )
  const output = splitTokens(
    input.output_tokens,
    input.output_tokens_details,
    "image",
  )
  const totalCostNanos = Math.round(
    (prompt.text * CODEX_BUILTIN_IMAGE_PRICING.textInput
      + prompt.image * CODEX_BUILTIN_IMAGE_PRICING.imageInput
      + output.image * CODEX_BUILTIN_IMAGE_PRICING.imageOutput)
      * 1_000,
  )
  return totalCostNanos > 0 ?
      { currency: "USD", source: "builtin", total_cost_nanos: totalCostNanos }
    : null
}
