import type { Context } from "hono"

import {
  fromClaudeDiscoveryModelId,
  toClaudeDiscoveryModelId,
} from "~/lib/catalog/claude-models"
import { stripInternalRequestHeaders } from "~/lib/http/internal-headers"
import {
  createModelListResponse,
  deduplicateModels,
  getAgentModels,
  getModelSourceId,
  withAdaptiveProviderDisplayNames,
} from "~/routes/models/model-discovery"

export async function handleClaudeModels(
  c: Context,
  options?: {
    filterModel?: (modelId: string) => boolean
  },
): Promise<Response> {
  const models = await getAgentModels(
    stripInternalRequestHeaders(c.req.raw.headers),
    { deferProviderDisplayNames: true },
  )
  const discovered = models.flatMap((model) => {
    const id = toClaudeDiscoveryModelId(model.id)
    if (
      getModelSourceId(model) !== model.id
      && fromClaudeDiscoveryModelId(id) !== model.id
    ) {
      return []
    }
    return [
      {
        ...model,
        id,
        ...(typeof model.claude_model_id === "string" ?
          { claude_model_id: toClaudeDiscoveryModelId(model.claude_model_id) }
        : {}),
      },
    ]
  })
  const deduplicated = deduplicateModels(discovered, (model) => model.id)
  const filterModel = options?.filterModel
  const filtered =
    filterModel ?
      deduplicated.filter((model) => filterModel(model.id))
    : deduplicated
  return createModelListResponse(c, withAdaptiveProviderDisplayNames(filtered))
}
