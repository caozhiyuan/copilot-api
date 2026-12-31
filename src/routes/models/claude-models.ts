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
} from "~/routes/models/model-discovery"

export async function handleClaudeModels(c: Context): Promise<Response> {
  const models = await getAgentModels(
    stripInternalRequestHeaders(c.req.raw.headers),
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
  return createModelListResponse(
    c,
    deduplicateModels(discovered, (model) => model.id),
  )
}
