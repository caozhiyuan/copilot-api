import { Hono, type Context } from "hono"

import { readSelectedGitHubToken } from "@copilot-api/runtime/auth/copilot-accounts"
import { readGitHubTokenFromEnv } from "@copilot-api/runtime/auth/credential-store"
import { loadProviderModelOptions } from "@copilot-api/runtime/catalog/provider-model-options"
import {
  loadModelsDevPricingTemplates,
  loadProviderPricingSnapshot,
} from "@copilot-api/runtime/catalog/provider-pricing"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { reloadServerConfig } from "~/services/config-reload"
import {
  deleteProviderManagementConfig,
  getProviderManagementConfig,
  saveProviderManagementConfig,
  type ProviderManagementConfig,
} from "@copilot-api/runtime/config/provider-management"
import { forwardError } from "~/lib/http/error"
import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { state } from "@copilot-api/runtime/state"

function isCopilotManagedExternally(): boolean {
  return state.githubTokenSource === "cli" || Boolean(readGitHubTokenFromEnv())
}

async function hasAvailableGitHubCopilot(): Promise<boolean> {
  return Boolean(
    state.githubToken
    ?? readGitHubTokenFromEnv()
    ?? (await readSelectedGitHubToken()),
  )
}

async function filterAvailableProviders(
  config: ProviderManagementConfig,
): Promise<ProviderManagementConfig> {
  const hasCopilotToken = await hasAvailableGitHubCopilot()
  if (!hasCopilotToken) {
    return {
      ...config,
      providers: config.providers.filter(
        (provider) => provider.name !== GITHUB_COPILOT_PROVIDER,
      ),
    }
  }

  if (!isCopilotManagedExternally()) return config

  return {
    ...config,
    providers: config.providers.map((provider) =>
      provider.name === GITHUB_COPILOT_PROVIDER ?
        { ...provider, removable: false }
      : provider,
    ),
  }
}

export const providersAdminRoutes = new Hono()

function handleMutationError(c: Context, error: unknown) {
  if (error instanceof ConfigEditorError) {
    return c.json(
      { error: { message: error.message, type: "invalid_request_error" } },
      error.code === "conflict" ? 409 : 400,
    )
  }
  return forwardError(c, error)
}

providersAdminRoutes.get("/", async (c) => {
  try {
    return c.json(await filterAvailableProviders(getProviderManagementConfig()))
  } catch (error) {
    return forwardError(c, error)
  }
})

providersAdminRoutes.put("/", async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json(
      {
        error: {
          message: "Invalid JSON request body.",
          type: "invalid_request_error",
        },
      },
      400,
    )
  }

  try {
    // Let reload compare the previous in-memory config with the new disk state.
    await withConfigMutation(() =>
      saveProviderManagementConfig(body, { invalidateCache: false }),
    )
    await reloadServerConfig()
    return c.json(await filterAvailableProviders(getProviderManagementConfig()))
  } catch (error) {
    return handleMutationError(c, error)
  }
})

providersAdminRoutes.delete("/:name", async (c) => {
  const name = c.req.param("name")

  try {
    await deleteProviderManagementConfig(name, async () => ({
      hasGitHubCopilot: Boolean(
        (state.githubTokenSource === "cli" ? state.githubToken : undefined)
        ?? readGitHubTokenFromEnv()
        ?? (await readSelectedGitHubToken()),
      ),
      copilotRemovable: !isCopilotManagedExternally(),
      revision: c.req.query("revision"),
      invalidateCache: false,
    }))
    await reloadServerConfig()
    return c.json(await filterAvailableProviders(getProviderManagementConfig()))
  } catch (error) {
    return handleMutationError(c, error)
  }
})

providersAdminRoutes.get("/model-options", async (c) => {
  try {
    return c.json(await loadProviderModelOptions())
  } catch (error) {
    return forwardError(c, error)
  }
})

providersAdminRoutes.get("/pricing", async (c) => {
  try {
    return c.json(await loadProviderPricingSnapshot(c.req.query("provider")))
  } catch (error) {
    return forwardError(c, error)
  }
})

providersAdminRoutes.get("/pricing/templates", async (c) => {
  try {
    return c.json(await loadModelsDevPricingTemplates(c.req.query("provider")))
  } catch (error) {
    return forwardError(c, error)
  }
})
