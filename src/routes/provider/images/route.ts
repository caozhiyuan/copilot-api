import { Hono, type Context } from "hono"

import { forwardError } from "~/lib/http/error"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { prepareImageJsonRequest } from "~/lib/images/image-json-request"
import { getDefaultImageModel } from "@copilot-api/core/image-models"
import { createHandlerLogger } from "~/lib/logger"
import { parseProviderModelAlias } from "~/lib/catalog/provider-model"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import {
  forwardCopilotImagesWithLogging,
  forwardProviderImagesWithLogging,
} from "~/routes/images/forward-provider-images"
import {
  imageEditRequestErrorResponse,
  withImageEditRequest,
} from "~/routes/images/multipart-edits"
import type { ParsedImagesRequest } from "~/routes/images/shared"
import type { CodexImagesOperation } from "~/services/codex/images"

const logger = createHandlerLogger("provider-images-handler")

export const providerImageRoutes = new Hono()

async function handleProviderImages(
  c: Context,
  operation: CodexImagesOperation,
): Promise<Response> {
  const provider = c.req.param("provider") ?? ""

  try {
    const initialProviderConfig =
      provider === GITHUB_COPILOT_PROVIDER ? null : (
        await resolveProviderConfig(provider, undefined, {
          skipOAuthSession: true,
        })
      )
    const providerNotFound = () =>
      c.json(
        {
          error: {
            message: `Provider '${provider}' not found or disabled`,
            type: "invalid_request_error",
          },
        },
        404,
      )

    if (!initialProviderConfig && provider !== GITHUB_COPILOT_PROVIDER) {
      return providerNotFound()
    }

    const isOAuthProvider =
      initialProviderConfig !== null
      && (initialProviderConfig.name === "codex"
        || initialProviderConfig.authType === "oauth2")

    const forward = async (
      request: Request,
      model?: string,
      multipartForm?: FormData,
    ) => {
      const context = { logger, provider, model, multipartForm }
      if (model !== undefined) setRequestUpstreamQuotaTarget(model)
      if (!initialProviderConfig) {
        return await forwardCopilotImagesWithLogging(
          request,
          operation,
          context,
        )
      }
      const providerConfig =
        isOAuthProvider ?
          await resolveProviderConfig(provider)
        : initialProviderConfig
      if (!providerConfig) return providerNotFound()
      return await forwardProviderImagesWithLogging(
        providerConfig,
        request,
        operation,
        context,
      )
    }

    const target = initialProviderConfig?.name ?? provider
    const defaultModel = getDefaultImageModel(target)
    const isMultipartEdit =
      operation === "edits"
      && c.req.header("content-type")?.includes("multipart/form-data")
    if (!defaultModel && !isMultipartEdit) return await forward(c.req.raw)

    return await withImageEditRequest(c, operation, async (multipart) => {
      if (!defaultModel) {
        if (!multipart) return await forward(c.req.raw)
        const request = await multipart.createRequest(undefined, target)
        return await forward(request, multipart.model, multipart.formData)
      }
      const parsed: ParsedImagesRequest =
        multipart ?? (await prepareImageJsonRequest(c.req.raw))
      try {
        const requested = parsed.model?.trim()
        const alias = requested ? parseProviderModelAlias(requested) : null
        const model =
          (alias?.provider === target ? alias.model : requested) || defaultModel
        const request =
          parsed.model === model && parsed.originalRequest ?
            parsed.originalRequest
          : await parsed.createRequest(model, target)
        return await forward(request, model, multipart?.formData)
      } catch (error) {
        await parsed.originalRequest?.body?.cancel().catch(() => {})
        throw error
      }
    })
  } catch (error) {
    const invalidRequest = imageEditRequestErrorResponse(c, error)
    if (invalidRequest) return invalidRequest
    logger.error(`provider.images.${operation}.error`, { provider, error })
    return await forwardError(c, error)
  }
}

providerImageRoutes.post("/generations", (c) =>
  handleProviderImages(c, "generations"),
)
providerImageRoutes.post("/edits", (c) => handleProviderImages(c, "edits"))
