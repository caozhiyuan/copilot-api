import type {
  AdminDiagnosticsResponse,
  UpstreamCooldownReason,
  UsageStoreHealthStatus,
} from '../../../shared/types/ipc'
import type { DashboardTranslateFn } from './dashboard-format'

export function formatDiagnosticDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds))
  if (safeSeconds < 60) return `${safeSeconds}s`
  const days = Math.floor(safeSeconds / 86_400)
  const hours = Math.floor((safeSeconds % 86_400) / 3_600)
  const minutes = Math.floor((safeSeconds % 3_600) / 60)
  const seconds = safeSeconds % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

export function formatCooldownRemaining(remainingMs: number): string {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1_000))
  return formatDiagnosticDuration(seconds)
}

function getUsageStoreLabel(
  t: DashboardTranslateFn,
  status: UsageStoreHealthStatus,
): string {
  if (status === 'ok') return t('dashboard.diagnosticsUsageStoreOk')
  if (status === 'degraded') return t('dashboard.diagnosticsUsageStoreDegraded')
  if (status === 'closing') return t('dashboard.diagnosticsUsageStoreClosing')
  return t('dashboard.diagnosticsUsageStoreDisabled')
}

function getCooldownReasonLabel(
  t: DashboardTranslateFn,
  reason: UpstreamCooldownReason,
): string {
  if (reason === 'rate_limit') {
    return t('dashboard.diagnosticsCooldownReasonRateLimit')
  }
  if (reason === 'auth') {
    return t('dashboard.diagnosticsCooldownReasonAuth')
  }
  return t('dashboard.diagnosticsCooldownReasonTransient')
}

export function RuntimeDiagnosticsCard({
  diagnostics,
  onClose,
  t,
}: {
  diagnostics: AdminDiagnosticsResponse
  onClose?: () => void
  t: DashboardTranslateFn
}) {
  const isHealthy = diagnostics.status === 'ok'
  const activeCooldowns = diagnostics.cooldowns.entries
  const usageTone =
    diagnostics.usageStore.status === 'ok' ?
      'text-green-600 dark:text-green-400'
    : (
      diagnostics.usageStore.status === 'degraded'
      || diagnostics.usageStore.status === 'closing'
    ) ?
      'text-amber-600 dark:text-amber-400'
    : 'text-ink-faint'

  return (
    <div
      data-testid="runtime-diagnostics-card"
      className="shrink-0 rounded-xl border border-line bg-surface p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-[13px] font-semibold uppercase tracking-wide text-ink-faint">
            {t('dashboard.diagnosticsTitle')}
          </h3>
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
              isHealthy ?
                'bg-green-50 text-green-700 dark:bg-green-500/15 dark:text-green-400'
              : 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isHealthy ? 'bg-green-500' : 'bg-amber-500'
              }`}
            />
            {isHealthy ?
              t('dashboard.diagnosticsHealthy')
            : t('dashboard.diagnosticsDegraded')}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <span className="text-[12px] text-ink-faint tabular-nums">
            {t('dashboard.diagnosticsUptime', {
              duration: formatDiagnosticDuration(diagnostics.uptimeSeconds),
            })}
          </span>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('providers.close')}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition hover:bg-sunken hover:text-ink"
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div className="mt-2 grid grid-cols-3 gap-2">
        <div className="rounded-lg border border-line bg-sunken px-2.5 py-1.5">
          <div className="text-[11px] text-ink-faint">
            {t('dashboard.diagnosticsUsageStore')}
          </div>
          <div className={`mt-0.5 text-[13px] font-semibold ${usageTone}`}>
            {getUsageStoreLabel(t, diagnostics.usageStore.status)}
          </div>
        </div>
        <div className="rounded-lg border border-line bg-sunken px-2.5 py-1.5">
          <div className="text-[11px] text-ink-faint">
            {t('dashboard.diagnosticsWebsocketPool')}
          </div>
          <div className="mt-0.5 truncate text-[13px] font-semibold text-ink tabular-nums">
            {t('dashboard.diagnosticsWebsocketSummary', {
              active: diagnostics.websocketPool.activeRequests,
              idle: diagnostics.websocketPool.idleConnections,
            })}
          </div>
        </div>
        <div className="rounded-lg border border-line bg-sunken px-2.5 py-1.5">
          <div className="text-[11px] text-ink-faint">
            {t('dashboard.diagnosticsCooldowns')}
          </div>
          <div
            className={`mt-0.5 text-[13px] font-semibold tabular-nums ${
              diagnostics.cooldowns.activeCount > 0 ?
                'text-amber-600 dark:text-amber-400'
              : 'text-ink'
            }`}
          >
            {diagnostics.cooldowns.activeCount > 0 ?
              String(diagnostics.cooldowns.activeCount)
            : t('dashboard.diagnosticsCooldownsNone')}
          </div>
        </div>
      </div>

      {activeCooldowns.length > 0 && (
        <div className="mt-2 max-h-[112px] space-y-1 overflow-y-auto">
          {activeCooldowns.map((entry, index) => {
            const label = entry.provider ?? entry.scope
            const reasonLabel = getCooldownReasonLabel(t, entry.reason)
            return (
              <div
                key={`${entry.scope}:${entry.candidateId}:${index}`}
                className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[12px] dark:border-amber-500/30 dark:bg-amber-500/15"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                <span className="truncate font-medium text-amber-900 dark:text-amber-300">
                  {label}
                </span>
                <span className="truncate text-amber-800/80 dark:text-amber-400/90">
                  {reasonLabel}
                  {entry.status !== undefined ? ` ${entry.status}` : ''}
                </span>
                {entry.strikes > 1 && (
                  <span className="shrink-0 text-amber-700/80 dark:text-amber-400/80">
                    {t('dashboard.diagnosticsCooldownStrikes', {
                      n: entry.strikes,
                    })}
                  </span>
                )}
                <span className="ml-auto shrink-0 font-mono text-amber-900 tabular-nums dark:text-amber-300">
                  {formatCooldownRemaining(entry.remainingMs)}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
