import consola from "consola"
import { setPluginRequestModel } from "~/lib/http/request-events"

import { resolveMappedModel } from "@copilot-api/runtime/config"
import { HTTPError } from "~/lib/http/error"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { isCopilotAvailableForDefaultRouting } from "~/services/copilot/runtime"
import { createHandlerLogger } from "~/lib/logger"
import type { ProviderModelAlias } from "~/lib/catalog/provider-model"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import {
  forwardCopilotImagesWithLogging,
  forwardProviderImagesWithLogging,
  forwardXaiImagesWithLogging,
} from "~/routes/images/forward-provider-images"
import type { CodexImagesOperation } from "~/services/codex/images"
import { translateXaiImageJsonRequest } from "~/routes/images/xai-json-request"
import { resolveImageRequestModel } from "~/routes/images/default-model"

export const logger = createHandlerLogger("images-handler")

export const imageRouteDependencies = {
  isGitHubCopilotAvailable: isCopilotAvailableForDefaultRouting as () =>
    boolean | Promise<boolean>,
  resolveMappedModel,
  resolveProviderConfig,
}

export interface ParsedImagesRequest {
  /** Rebuilds the forwarding request with the resolved model in the body. */
  createRequest: (
    model: string,
    provider?: string,
  ) => Request | Promise<Request>
  model: string | undefined
  /** Disk-backed form retained for multipart request metadata logging. */
  formData?: FormData
  /** Unchanged request, forwarded as-is when no rebuild is needed. */
  originalRequest?: Request
}

/**
 * Apply model mappings and resolve automatic defaults before dispatching.
 * Explicit targets retain their model and never fall back to another provider.
 */
export async function routeImagesRequest(
  operation: CodexImagesOperation,
  parsed: ParsedImagesRequest,
): Promise<Response> {
  if (parsed.model) setPluginRequestModel(parsed.model)
  let alias: ProviderModelAlias
  try {
    alias = await resolveImageRequestModel(
      parsed.model?.trim() ?
        imageRouteDependencies.resolveMappedModel(parsed.model.trim())
      : undefined,
      {
        resolveProviderConfig: imageRouteDependencies.resolveProviderConfig,
        isGitHubCopilotAvailable:
          imageRouteDependencies.isGitHubCopilotAvailable,
      },
    )
  } catch (error) {
    await parsed.originalRequest?.body?.cancel().catch(() => {})
    throw error
  }

  consola.debug(
    `Resolved image model: ${parsed.model ?? "(default)"} -> ${alias.provider}/${alias.model}`,
  )
  const request =
    (
      parsed.originalRequest
      && (alias.provider === "xai" || parsed.model === alias.model)
    ) ?
      parsed.originalRequest
    : await parsed.createRequest(alias.model, alias.provider)

  setRequestUpstreamQuotaTarget(alias.model)
  if (alias.provider === GITHUB_COPILOT_PROVIDER) {
    return await forwardCopilotImagesWithLogging(request, operation, {
      logger,
      ...alias,
      multipartForm: parsed.formData,
    })
  }

  const providerConfig = await imageRouteDependencies.resolveProviderConfig(
    alias.provider,
  )
  if (!providerConfig) {
    await request.body?.cancel().catch(() => {})
    throw new HTTPError(
      `Provider '${alias.provider}' not found or disabled`,
      Response.json(
        {
          error: {
            message: `Provider '${alias.provider}' not found or disabled`,
            type: "invalid_request_error",
          },
        },
        { status: 404 },
      ),
    )
  }
  if (alias.provider !== "xai") {
    return await forwardProviderImagesWithLogging(
      providerConfig,
      request,
      operation,
      { logger, ...alias, multipartForm: parsed.formData },
    )
  }

  const translated = await translateXaiImageJsonRequest(
    request,
    operation,
    alias.model,
  )
  return await forwardXaiImagesWithLogging(
    providerConfig,
    request,
    operation,
    translated.payload,
    { logger, ...alias, multipartForm: parsed.formData },
    translated.body,
  )
}
