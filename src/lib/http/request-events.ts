import { randomUUID } from "node:crypto"
import type { MiddlewareHandler } from "hono"

import type {
  GatewayPlugins,
  PluginRequest,
  GatewayPluginEvents,
} from "../plugins/gateway-plugins"
import {
  formatPluginActualModel,
  getRequestModelObserver,
  requestContext,
  type RequestTiming,
} from "./request-context"
import { endTraceAttempt, saveTrace, startTrace } from "./request-trace"
import { debugExecution } from "../logger"
import { enqueueTokenUsageTiming } from "../token-usage/store"

const TRACKED =
  /(?:\/(?:chat\/completions|responses|messages|alpha\/search)|\/models\/.+:(?:streamGenerateContent|generateContent))$/u
const IMAGE_REQUEST = /\/images\/(generations|edits)$/u

// Called only where the handler already has a parsed payload.
export function setPluginRequestModel(
  model: string,
  stream?: boolean | null,
): void {
  const trace = requestContext.getStore()?.trace
  if (trace && stream === true) trace.stream = true
  getRequestModelObserver()?.setModel(model)
}

export function startRequestTiming(
  onFirstToken?: (firstTokenMs: number) => void,
) {
  const started = performance.now()
  let safeguardStarted: number | undefined
  const endSafeguard = (ended: number) => {
    if (safeguardStarted === undefined) return
    timing.safeguardDurationMs =
      (timing.safeguardDurationMs ?? 0) + (ended - safeguardStarted)
    safeguardStarted = undefined
  }
  const timing: RequestTiming = {
    id: randomUUID(),
    firstTokenMs: null,
    durationMs: null,
    safeguardDurationMs: null,
    outcome: null,
    hasUsage: false,
    startSafeguard: () => {
      safeguardStarted = performance.now()
      return () => endSafeguard(performance.now())
    },
    recordFirstToken: () => {
      if (timing.outcome !== null || timing.firstTokenMs !== null) return
      timing.firstTokenMs = performance.now() - started
      onFirstToken?.(timing.firstTokenMs)
    },
  }
  const finish = (outcome: NonNullable<RequestTiming["outcome"]>) => {
    if (timing.outcome !== null) return
    const ended = performance.now()
    // A disconnect can finish the parent before the review promise settles.
    endSafeguard(ended)
    const durationMs = ended - started
    timing.durationMs = durationMs
    timing.outcome =
      outcome === "completed" && timing.protocolFailed ? "error" : outcome
    if (timing.hasUsage) enqueueTokenUsageTiming(timing)
    return {
      durationMs,
      firstTokenMs: timing.firstTokenMs,
      outcome: timing.outcome,
    }
  }
  return { timing, finish, started }
}

export function requestEventsMiddleware(
  plugins: GatewayPlugins | undefined,
  port: number,
): MiddlewareHandler {
  return async (c, next) => {
    const isImageRequest = IMAGE_REQUEST.test(c.req.path)
    if (
      c.req.method !== "POST"
      || (!TRACKED.test(c.req.path) && !isImageRequest)
    ) {
      return await next()
    }
    const store = requestContext.getStore()
    if (!store) return await next()
    // Images retain SQLite timing without publishing plugin events.
    const requestPlugins = isImageRequest ? undefined : plugins
    const {
      timing,
      finish: finishTiming,
      started,
    } = startRequestTiming((firstTokenMs) =>
      requestPlugins?.publish("request.first_token", {
        ...info,
        firstTokenMs,
      }),
    )
    const info: PluginRequest = {
      id: timing.id,
      traceId: store.traceId,
      userAgent: store.userAgent,
      sessionId: store.sessionAffinity?.trim() || null,
      path: c.req.path,
      port,
      startedAt: Date.now(),
      model: null,
      actualModel: null,
    }
    const signal = c.req.raw.signal
    store.requestTiming = timing
    const traceMode = startTrace(store, info.path, started, c.req.raw.headers)
    let status = 0
    const finish = (outcome: GatewayPluginEvents["request.end"]["outcome"]) => {
      const finished = finishTiming(outcome)
      if (!finished) return
      void saveTrace(store, traceMode, info.startedAt, info.model, status)
      debugExecution("execution.end", {
        traceId: info.traceId,
        requestId: info.id,
        model: info.model,
        actualModel: info.actualModel,
        status,
        ...finished,
      })
      requestPlugins?.publish("request.end", {
        ...info,
        ...finished,
        status,
      })
      signal.removeEventListener("abort", abort)
    }
    const abort = () => finish("cancelled")
    // Model names also belong to the request log when plugins are disabled.
    store.modelObserver = {
      setModel: (model) => {
        if (
          timing.outcome !== null
          || typeof model !== "string"
          || !model
          || info.model === model
        )
          return
        info.model = model
        requestPlugins?.publish("request.model", info)
      },
      setActualModel: (model) => {
        if (
          timing.outcome !== null
          || typeof model !== "string"
          || !model
          || info.actualModel === model
        )
          return
        info.actualModel = model
        requestPlugins?.publish("request.actual_model", info)
      },
    }
    if (requestPlugins?.enabled)
      store.pluginRequest = {
        id: info.id,
        ...store.modelObserver,
        setSessionId: (sessionId) => {
          if (!sessionId || info.sessionId === sessionId) return
          info.sessionId = sessionId
          if (timing.outcome === null)
            requestPlugins.publish("request.session", info)
        },
        recordFirstToken: timing.recordFirstToken,
        recordUsage: (event) =>
          requestPlugins.publish("usage.recorded", {
            ...event,
            requestId: info.id,
            userAgent: info.userAgent,
            sessionId: event.session_id || null,
            actualModel: formatPluginActualModel(
              event.model,
              event.provider_name,
            ),
          }),
      }
    requestPlugins?.publish("request.start", info)
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
    try {
      await next()
      const response = c.res
      status = response.status
      endTraceAttempt({ status })
      if (
        store.trace
        && response.headers.get("content-type")?.includes("text/event-stream")
      )
        store.trace.stream = true
      if (!response.body) {
        finish(status >= 400 ? "error" : "completed")
        return
      }
      const reader = (response.body as ReadableStream<Uint8Array>).getReader()
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const result = await reader.read()
            if (result.done) {
              finish(status >= 400 ? "error" : "completed")
              controller.close()
              reader.releaseLock()
              return
            }
            controller.enqueue(result.value)
          } catch (error) {
            finish("error")
            controller.error(error)
            reader.releaseLock()
          }
        },
        async cancel(reason) {
          finish("cancelled")
          try {
            await reader.cancel(reason)
          } finally {
            reader.releaseLock()
          }
        },
      })
      c.res = new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    } catch (error) {
      finish("error")
      throw error
    }
  }
}
