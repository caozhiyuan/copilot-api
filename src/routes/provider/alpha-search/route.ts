import { Hono } from "hono"

import { forwardError } from "~/lib/http/error"
import { createHandlerLogger, debugJsonAsync } from "~/lib/logger"
import { resolveProviderConfig } from "~/lib/providers/provider-resolver"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import { handleAlphaSearchRequest } from "~/routes/alpha-search/route"
import {
  createProviderProxyResponse,
  forwardProviderAlphaSearch,
} from "~/services/providers/provider-proxy"

const logger = createHandlerLogger("provider-alpha-search-handler")

export const providerAlphaSearchRoutes = new Hono()

export const providerAlphaSearchRouteDependencies = {
  createProviderProxyResponse,
  forwardProviderAlphaSearch,
  handleAlphaSearchRequest,
  resolveProviderConfig,
}

async function readAlphaSearchModel(
  request: Request,
): Promise<string | undefined> {
  try {
    const body: unknown = await request.clone().json()
    if (
      typeof body === "object"
      && body !== null
      && "model" in body
      && typeof body.model === "string"
    ) {
      return body.model
    }
  } catch {
    // Let downstream validation return the normal 400 error.
  }
  return undefined
}

providerAlphaSearchRoutes.post("/", async (c) => {
  const provider = c.req.param("provider") ?? ""

  try {
    const model = await readAlphaSearchModel(c.req.raw)
    if (model) setRequestUpstreamQuotaTarget(model)
    const providerConfig =
      await providerAlphaSearchRouteDependencies.resolveProviderConfig(provider)
    if (!providerConfig) {
      return c.json(
        {
          error: {
            message: `Provider '${provider}' not found or disabled`,
            type: "invalid_request_error",
          },
        },
        404,
      )
    }

    if (providerConfig.name === "codex") {
      return await providerAlphaSearchRouteDependencies.handleAlphaSearchRequest(
        c,
        providerConfig,
      )
    }

    await debugJsonAsync(logger, "provider.alpha_search.request", async () => ({
      body: await c.req.raw.clone().text(),
      provider,
    }))

    const upstreamResponse =
      await providerAlphaSearchRouteDependencies.forwardProviderAlphaSearch(
        providerConfig,
        c.req.raw,
        { clientSignal: c.req.raw.signal },
      )

    await debugJsonAsync(
      logger,
      "provider.alpha_search.response",
      async () => ({
        body: await upstreamResponse.clone().text(),
        provider,
        statusCode: upstreamResponse.status,
      }),
    )

    return providerAlphaSearchRouteDependencies.createProviderProxyResponse(
      upstreamResponse,
    )
  } catch (error) {
    logger.error("provider.alpha_search.error", { provider, error })
    return await forwardError(c, error)
  }
})
