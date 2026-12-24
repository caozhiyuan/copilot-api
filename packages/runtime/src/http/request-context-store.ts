import { AsyncLocalStorage } from "node:async_hooks"

import type { SubagentMarker } from "./subagent"
import type {
  ApiKeyRateLimitLease,
  GatewayApiKeyConfig,
} from "@copilot-api/core/types/api-key"
import type { RequestEventObserver } from "@copilot-api/core/types/gateway-plugins"
import type {
  TraceDetail,
  RequestTiming,
  UpstreamQuotaTarget,
} from "@copilot-api/core/types/token-usage"
import type { State } from "../state"

export type { UpstreamQuotaTarget } from "@copilot-api/core/types/token-usage"

export interface RequestContext {
  apiKey?: GatewayApiKeyConfig
  apiKeyUsageIds?: Set<string>
  upstreamCredentials?: Map<string, string>
  copilotRuntime?: State
  upstreamQuotaTarget?: UpstreamQuotaTarget
  rateLimitLease?: ApiKeyRateLimitLease
  traceId: string
  startTime: number
  userAgent: string
  sessionAffinity: string | undefined
  rootSessionId?: string
  isClaudeCode?: boolean
  safeguardsReview?: boolean
  parentSessionId: string | undefined
  subagent?: SubagentMarker | null
  modelObserver?: Pick<RequestEventObserver, "setModel" | "setActualModel">
  pluginRequest?: RequestEventObserver
  requestTiming?: RequestTiming
  trace?: TraceDetail
  traceStarted?: number
}

const asyncLocalStorage = new AsyncLocalStorage<RequestContext>()

export const requestContext = {
  getStore: () => asyncLocalStorage.getStore(),
  run: <T>(context: RequestContext, callback: () => T) =>
    asyncLocalStorage.run(context, callback),
}
