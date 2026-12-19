import type { Protocol } from "~/lib/catalog/model-capabilities"
import { resolveMappedModelTargets } from "@copilot-api/runtime/config"
import { requestContext } from "~/lib/http/request-context"
import { executeWithModelTargetFailover } from "~/services/upstream-failover"

interface ModelAttempt<Payload> {
  readonly requestedModel: string
  readonly targetModel: string
  readonly hasFallbackTargets: boolean
  readonly payload: Payload
}

interface DispatchOptions<Payload> {
  client: Protocol
  requestedModel: string
  payload: Payload
  clientSignal: AbortSignal
  mappingSource?: string
  targets?: string[]
  serviceTier?: string
  execute: (attempt: ModelAttempt<Payload>) => Promise<Response>
}

// Keep routing policy independent from the wire format. Gemini carries the
// model in the URL, while the other protocols carry it in the request body.
export async function dispatchGeneration<Payload>(
  options: DispatchOptions<Payload>,
): Promise<Response> {
  const { requestedModel, mappingSource, clientSignal, payload } = options
  const targets =
    options.targets
    ?? resolveMappedModelTargets(mappingSource ?? requestedModel)
  const hasFallbackTargets = targets.length > 1
  const execute = (targetModel: string) => {
    if (options.client === "gemini") {
      const timing = requestContext.getStore()?.requestTiming
      if (timing) timing.protocolFailed = false
    }
    return options.execute({
      requestedModel,
      targetModel,
      hasFallbackTargets,
      // Adapters normalize nested payloads in place. Never feed a backup
      // the previous candidate's tool list, messages or compaction state.
      payload: hasFallbackTargets ? structuredClone(payload) : payload,
    })
  }
  // A single Messages request sets its own quota target after auto selection.
  // Looking up a Copilot model here would precede provider alias resolution.
  if (options.client === "messages" && !hasFallbackTargets) {
    return execute(targets[0] ?? mappingSource ?? requestedModel)
  }
  const { response } = await executeWithModelTargetFailover({
    requestedModel,
    mappingSource,
    targets,
    clientSignal,
    quotaTarget: { serviceTier: options.serviceTier },
    execute,
  })
  return response
}
