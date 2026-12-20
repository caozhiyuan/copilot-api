import type { Context } from "hono"
import { bindResponsesExecution } from "~/routes/responses/http-execution"
import { executeProviderResponses } from "~/services/execution/responses/provider"

export { providerResponsesHandlerDependencies } from "~/services/execution/responses/provider"

export function handleProviderResponsesForProvider(
  c: Context,
  options: Parameters<typeof executeProviderResponses>[1],
) {
  return executeProviderResponses(bindResponsesExecution(c), options)
}
