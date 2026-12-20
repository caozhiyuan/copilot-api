import { AsyncLocalStorage } from "node:async_hooks"
import { requestContext } from "./request-context"

// The first credential belongs to its model attempt. Only switching to another
// credential or model consumes an additional slot from the same budget.
interface Attempt {
  budget: { used: number; limit: number }
  number: number
  reserveBackup: boolean
}

export const currentAttempt = new AsyncLocalStorage<Attempt>()

export function withModelContext<T>(execute: () => T): T {
  const parent = requestContext.getStore()
  if (!parent) return execute()
  // Timing, rate-limit leases and usage deduplication span the entire request.
  // OAuth caches are keyed by the child context, including during account peeks.
  parent.apiKeyUsageIds ??= new Set()
  return requestContext.run(
    {
      ...parent,
      upstreamQuotaTarget: undefined,
      upstreamCredentials: undefined,
      copilotRuntime: undefined,
    },
    execute,
  )
}

export async function withCredentialContext(
  provider: string,
  execute: () => Promise<Response>,
): Promise<Response> {
  const parent = requestContext.getStore()
  if (!parent) return execute()
  const credentials = new Map(parent.upstreamCredentials)
  credentials.delete(provider)
  const child = { ...parent, upstreamCredentials: credentials }
  const response = await requestContext.run(child, execute)
  // Usage is recorded by the caller after the winning response is returned.
  if (response.ok) {
    const winner = credentials.get(provider)
    if (winner === undefined) parent.upstreamCredentials?.delete(provider)
    else {
      parent.upstreamCredentials ??= new Map()
      parent.upstreamCredentials.set(provider, winner)
    }
  }
  return response
}
