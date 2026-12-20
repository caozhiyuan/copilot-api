import { HTTPError } from "~/lib/http/error"
import { isCopilotAvailableForDefaultRouting } from "~/services/copilot/runtime"
import {
  DEFAULT_IMAGE_MODELS,
  IMAGE_PROVIDER_PRIORITY,
} from "@copilot-api/core/image-models"
import {
  parseProviderModelAlias,
  type ProviderModelAlias,
} from "~/lib/catalog/provider-model"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import {
  isQuotaCooldownError,
  setRequestUpstreamQuotaTarget,
  type UpstreamQuotaCooldownError,
} from "~/lib/providers/upstream-quota-cooldown"

/** Only missing models and bare gpt-image-2 select an available default. */
export async function resolveImageRequestModel(
  requestedModel: string | undefined,
  options: {
    resolveProviderConfig?: typeof resolveProviderConfig
    isGitHubCopilotAvailable?: () => boolean | Promise<boolean>
  } = {},
): Promise<ProviderModelAlias> {
  const requested = requestedModel?.trim()
  if (requested && requested !== DEFAULT_IMAGE_MODELS.codex) {
    const alias = parseProviderModelAlias(requested)
    if (alias) return alias

    return { provider: "codex", model: requested }
  }

  let cooldownError: UpstreamQuotaCooldownError | undefined
  for (const provider of IMAGE_PROVIDER_PRIORITY) {
    const model = DEFAULT_IMAGE_MODELS[provider]
    setRequestUpstreamQuotaTarget(model)
    if (provider === "github-copilot") {
      if (
        await (
          options.isGitHubCopilotAvailable
          ?? isCopilotAvailableForDefaultRouting
        )()
      ) {
        return { provider, model }
      }
      continue
    }
    try {
      const resolved = await (
        options.resolveProviderConfig ?? resolveProviderConfig
      )(provider)
      if (resolved !== null) return { provider, model }
    } catch (error) {
      if (isQuotaCooldownError(error)) {
        if (!cooldownError || error.retryAt < cooldownError.retryAt) {
          cooldownError = error
        }
        continue
      }
      throw error
    }
  }
  if (cooldownError) throw cooldownError
  throw new HTTPError(
    "No enabled image provider is available",
    Response.json(
      {
        error: {
          message: "No enabled image provider is available",
          type: "invalid_request_error",
        },
      },
      { status: 404 },
    ),
  )
}
