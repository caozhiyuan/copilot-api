import type { AdminDiagnosticsResponse } from '@copilot-api/core/types/admin'

export function isAdminDiagnosticsResponse(
  value: unknown,
): value is AdminDiagnosticsResponse {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const usageStore = record.usageStore as Record<string, unknown> | undefined
  const websocketPool = record.websocketPool as
    Record<string, unknown> | undefined
  const cooldowns = record.cooldowns as Record<string, unknown> | undefined
  return (
    (record.status === 'ok' || record.status === 'degraded')
    && typeof record.uptimeSeconds === 'number'
    && Boolean(usageStore && typeof usageStore.status === 'string')
    && Boolean(
      websocketPool
      && typeof websocketPool.idleConnections === 'number'
      && typeof websocketPool.activeRequests === 'number',
    )
    && Boolean(
      cooldowns
      && typeof cooldowns.activeCount === 'number'
      && Array.isArray(cooldowns.entries),
    )
    && Array.isArray(record.providers)
  )
}
