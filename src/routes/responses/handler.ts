import type { Context } from "hono"
import { setPluginRequestModel } from "~/lib/http/request-events"
import type { ResponsesPayload } from "~/lib/types/responses"
import { executeResponses } from "~/services/execution/responses/execute"
import { bindResponsesExecution } from "./http-execution"

export { responsesHandlerDependencies } from "~/services/execution/responses/execute"

export async function handleResponses(c: Context) {
  const payload = await c.req.json<ResponsesPayload>()
  setPluginRequestModel(payload.model, payload.stream)
  return executeResponses(bindResponsesExecution(c), payload)
}
