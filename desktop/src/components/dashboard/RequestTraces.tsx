import { useEffect, useRef, useState } from 'react'
import type {
  RequestTrace,
  TracePage,
  TraceSummary,
} from '@copilot-api/core/types/token-usage'
import {
  formatLatency,
  formatOutputSpeed,
  formatTokenCost,
} from '../../lib/token-usage-format'
import {
  formatEventTime,
  formatTokenCount,
  type DashboardTranslateFn,
} from './dashboard-format'

const button =
  'rounded-md border border-line bg-surface px-2 py-1 text-ink-soft hover:bg-sunken disabled:opacity-40'
const usageMetricClass =
  'trace-tall:col-span-2 trace-tall:grid trace-tall:grid-cols-2 trace-tall:gap-x-3'
const outcomes = {
  completed: 'dashboard.traceCompleted',
  error: 'dashboard.traceError',
  cancelled: 'dashboard.traceCancelled',
} as const

type CommonProps = {
  apiKeyId?: string
  readOnlyFetch?: Window['electronAPI']['fetchRequestTraces']
  t: DashboardTranslateFn
}

function Outcome({ row, t }: { row: TraceSummary; t: DashboardTranslateFn }) {
  return (
    <span
      className={
        row.outcome === 'error' ? 'text-red-500'
        : row.outcome === 'completed' ?
          'text-emerald-600 dark:text-emerald-400'
        : 'text-ink-faint'
      }
    >
      {row.status} {t(outcomes[row.outcome])}
    </span>
  )
}

export function TraceList({
  period,
  apiKeyId,
  readOnlyFetch,
  onSelect,
  t,
}: CommonProps & {
  period: string
  onSelect: (id: string) => void
}) {
  const [page, setPage] = useState(1)
  const [traceId, setTraceId] = useState('')
  const [outcome, setOutcome] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [result, setResult] = useState<TracePage | null>()
  const fetchTraces = readOnlyFetch ?? window.electronAPI.fetchRequestTraces
  useEffect(() => {
    let current = true
    setResult(undefined)
    void fetchTraces({ period, page, apiKeyId, traceId, outcome })
      .then((data) => {
        if (current) setResult(data as TracePage | null)
      })
      .catch(() => {
        if (current) setResult(null)
      })
    return () => {
      current = false
    }
  }, [fetchTraces, period, apiKeyId, page, traceId, outcome, refresh])
  const pages = Math.max(1, Math.ceil((result?.total ?? 0) / 20))
  return (
    <div className="text-[13px] text-ink-soft">
      <form
        className="flex flex-wrap items-center gap-2 p-2"
        onSubmit={(event) => {
          event.preventDefault()
          setTraceId(
            (
              event.currentTarget.elements.namedItem(
                'trace',
              ) as HTMLInputElement
            ).value.trim(),
          )
          setPage(1)
          setRefresh((value) => value + 1)
        }}
      >
        <input
          name="trace"
          type="search"
          maxLength={64}
          placeholder={t('dashboard.traceSearch')}
          aria-label={t('dashboard.traceSearch')}
          className="min-w-40 flex-1 rounded-md border border-line bg-surface px-2 py-1 font-mono"
        />
        <select
          aria-label={t('dashboard.traceAll')}
          className={button}
          value={outcome}
          onChange={(e) => {
            setOutcome(e.target.value)
            setPage(1)
          }}
        >
          <option value="">{t('dashboard.traceAll')}</option>
          {Object.entries(outcomes).map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
        <button className={button} type="submit">
          {t('dashboard.traceReload')}
        </button>
        <button
          className={button}
          type="button"
          disabled={page <= 1}
          onClick={() => setPage(page - 1)}
        >
          {t('dashboard.previous')}
        </button>
        {page} / {pages}
        <button
          className={button}
          type="button"
          disabled={page >= pages}
          onClick={() => setPage(page + 1)}
        >
          {t('dashboard.next')}
        </button>
      </form>
      <p className="px-3 pb-1 text-xs text-ink-faint">
        {t(
          readOnlyFetch ?
            'dashboard.traceKeyHint'
          : 'dashboard.traceFilterHint',
        )}
      </p>
      {!result?.items.length ?
        <div className="p-3">
          {t(
            result === undefined ? 'dashboard.loading'
            : result === null ? 'dashboard.traceFailed'
            : 'dashboard.traceNone',
          )}
        </div>
      : <div className="max-h-72 overflow-auto">
          <table className="w-full text-left whitespace-nowrap">
            <thead className="sticky top-0 bg-surface text-ink-faint">
              <tr>
                {[
                  t('dashboard.tokenUsageTime'),
                  'Trace ID',
                  ...(readOnlyFetch ?
                    [t('dashboard.tokenUsageModel')]
                  : [
                      t('dashboard.traceRequested'),
                      t('dashboard.traceActual'),
                      'Provider',
                    ]),
                  t('dashboard.traceAttempts'),
                  t('dashboard.traceFirst'),
                  t('dashboard.tokenUsageDuration'),
                  t('dashboard.traceOutcome'),
                ].map((label) => (
                  <th key={label} className="px-2.5 py-1.5">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.items.map((row) => (
                <tr key={row.request_id} className="border-t border-line-soft">
                  <td className="px-2.5 py-2">
                    {formatEventTime(row.created_at_ms)}
                  </td>
                  <td className="px-2.5">
                    <button
                      type="button"
                      className="max-w-40 cursor-pointer truncate font-mono select-text underline decoration-dotted"
                      title={row.trace_id}
                      onClick={(click) => {
                        if (
                          click.detail > 0
                          && window.getSelection()?.isCollapsed === false
                        )
                          return
                        onSelect(row.request_id)
                      }}
                    >
                      {row.trace_id}
                    </button>
                  </td>
                  {[
                    ...(readOnlyFetch ?
                      [row.usage_models?.join(' / ')]
                    : [
                        row.requested_model,
                        row.actual_model,
                        row.provider_name,
                      ]),
                    row.attempt_count,
                    formatLatency(row.first_token_ms),
                    formatLatency(row.duration_ms),
                  ].map((v, i) => (
                    <td
                      key={i}
                      title={String(v ?? '')}
                      className="max-w-48 truncate px-2.5"
                    >
                      {v ?? '—'}
                    </td>
                  ))}
                  <td className="px-2.5">
                    <Outcome row={row} t={t} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      }
    </div>
  )
}

function TraceBody({
  trace,
  readOnly,
  onSelect,
  t,
}: {
  trace: RequestTrace
  readOnly: boolean
  onSelect: (id: string) => void
  t: DashboardTranslateFn
}) {
  const { detail, duration_ms: duration, first_token_ms: first } = trace
  const { safeguardMs, safeguardStartMs, safeguardRequestId } = detail
  const safeguardEnd =
    safeguardStartMs === undefined || safeguardMs === undefined ?
      undefined
    : Math.min(duration, safeguardStartMs + safeguardMs)
  const generation =
    first === null ? null : (
      Math.max(
        0,
        duration
          - first
          - (safeguardEnd === undefined ?
            (safeguardMs ?? 0)
          : Math.max(0, safeguardEnd - Math.max(first, safeguardStartMs ?? 0))),
      )
    )
  const percent = (ms: number) =>
    Math.min(100, Math.max(0, (ms / Math.max(duration, 1)) * 100)) + '%'
  return (
    <div className="space-y-5 p-5 text-ink-soft trace-tall:space-y-6 trace-tall:p-6">
      <div className="-mt-[5px]! mb-[25px]! trace-tall:mb-[29px]! flex flex-wrap gap-2 font-semibold">
        <Outcome row={trace} t={t} /> {detail.failure} · {detail.client} ·{' '}
        {t(
          detail.stream ? 'dashboard.traceStream' : 'dashboard.traceNonStream',
        )}
      </div>
      <div className="break-all font-mono text-xs trace-tall:text-[0.875em]">
        Trace ID · {trace.trace_id}
        <br />
        {new Date(trace.created_at_ms).toLocaleString()}
      </div>
      <div
        className={`grid gap-2 rounded-lg bg-sunken p-3 trace-tall:gap-4 trace-tall:p-5 ${safeguardMs === undefined ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-4'}`}
      >
        {[
          [t('dashboard.traceFirst'), first],
          [t('dashboard.traceGeneration'), generation],
          ...(safeguardMs === undefined ?
            []
          : [[t('dashboard.traceSafeguard'), safeguardMs]]),
          [t('dashboard.tokenUsageDuration'), duration],
        ].map(([label, ms]) => (
          <div key={String(label)}>
            {label}
            <div className="text-lg font-semibold text-ink trace-tall:text-[1.35em]">
              {formatLatency(ms as number | null)}
            </div>
          </div>
        ))}
      </div>
      {readOnly ?
        <div className="break-all">
          {t('dashboard.tokenUsageModel')} ·{' '}
          <strong>
            {[...new Set(trace.usage.map((u) => u.model).filter(Boolean))].join(
              ' / ',
            ) || '—'}
          </strong>
        </div>
      : <div className="space-y-2 break-all trace-tall:space-y-3">
          <div>
            {t('dashboard.traceRequested')} ·{' '}
            <strong>{trace.requested_model ?? '—'}</strong>
          </div>
          {detail.mapping
            && (detail.mapping.source !== trace.requested_model
              || detail.mapping.targets.length > 1
              || detail.mapping.targets[0] !== trace.requested_model) && (
              <div>
                {t('dashboard.traceMapping')} · {detail.mapping.source} →{' '}
                {detail.mapping.targets.join(' / ') || '—'}
              </div>
            )}
          <div>
            {t('dashboard.traceActual')} ·{' '}
            <strong>
              {[trace.provider_name, trace.actual_model]
                .filter(Boolean)
                .join(' / ') || '—'}
            </strong>
          </div>
        </div>
      }
      <section className="space-y-3 trace-tall:space-y-4">
        <h3 className="font-semibold text-ink">
          {t('dashboard.traceTimeline')}
        </h3>
        {detail.attempts.map((a, i) => (
          <div
            key={i}
            className="space-y-1 rounded-lg border border-line p-3 trace-tall:space-y-2 trace-tall:p-5"
          >
            <div className="flex justify-between gap-3">
              <strong className="break-all">
                #{i + 1}
                {!readOnly
                  && ' · '
                    + [a.provider, a.model ?? a.target]
                      .filter(Boolean)
                      .join(' / ')}
              </strong>
              <span className="shrink-0 font-mono">
                {a.status} · {formatLatency(a.durationMs)}
              </span>
            </div>
            <div className="text-xs text-ink-faint trace-tall:text-[0.875em]">
              +{formatLatency(a.startMs)}
              {!readOnly && (
                <>
                  {' '}
                  · {detail.protocol} → {a.protocol ?? '—'} ·{' '}
                  {a.transport?.toUpperCase()} {a.account}
                </>
              )}
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-sunken trace-tall:h-2">
              <div
                className={`h-full min-w-px rounded-full ${a.failure || (a.status ?? 0) >= 400 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                style={{
                  marginLeft: percent(a.startMs),
                  width: percent(a.durationMs ?? 0),
                }}
              />
            </div>
            <div className="text-amber-700 dark:text-amber-400">
              {a.failure}{' '}
              {a.retry
                && t(
                  a.retry === 'credential' ?
                    'dashboard.traceRetryKey'
                  : 'dashboard.traceRetryModel',
                )}{' '}
              {a.cooldownMs !== undefined
                && t('dashboard.traceCooldown')
                  + ' '
                  + formatLatency(a.cooldownMs)}
            </div>
          </div>
        ))}
        {safeguardRequestId && (
          <button
            type="button"
            className={button}
            onClick={() => onSelect(safeguardRequestId)}
          >
            {t('dashboard.traceOpenSafeguard')}
          </button>
        )}
        {(first !== null || safeguardEnd !== undefined) && (
          <div className="relative h-2 overflow-hidden rounded-full bg-sunken trace-tall:h-3">
            {first !== null && (
              <div
                className="h-full bg-sky-500"
                style={{
                  marginLeft: percent(first),
                  width: percent(
                    safeguardEnd === undefined ?
                      (generation ?? 0)
                    : duration - first,
                  ),
                }}
              />
            )}
            {safeguardStartMs !== undefined && safeguardEnd !== undefined && (
              <div
                className="absolute inset-y-0 bg-violet-500"
                title={t('dashboard.traceSafeguard')}
                style={{
                  left: percent(safeguardStartMs),
                  width: percent(safeguardEnd - safeguardStartMs),
                }}
              />
            )}
          </div>
        )}
        <div className="flex justify-between text-xs trace-tall:text-[0.875em]">
          <span>
            {t('dashboard.traceFirst')} · {formatLatency(first)}
          </span>
          <span>
            {t('dashboard.traceEnd')} · {formatLatency(duration)}
          </span>
        </div>
      </section>
      <section className="space-y-2 trace-tall:space-y-4">
        <h3 className="font-semibold text-ink">{t('dashboard.tokenUsage')}</h3>
        {!trace.usage.length && <p>{t('dashboard.noTokenUsage')}</p>}
        {trace.usage.map((u, i) => (
          <div
            key={i}
            className="grid grid-cols-2 gap-2 rounded-lg bg-sunken p-3 trace-tall:items-start trace-tall:gap-x-3 trace-tall:gap-y-[clamp(0.5rem,1.4dvh,1.75rem)] trace-tall:p-5"
          >
            <strong className="break-all">{u.model || `#${i + 1}`}</strong>
            <span className="trace-tall:text-right">
              {formatOutputSpeed(u.output_tokens_per_second)}
            </span>
            {[
              [t('dashboard.tokenUsageInput'), u.input_tokens],
              [t('dashboard.tokenUsageOutput'), u.output_tokens],
              [t('dashboard.tokenUsageCacheRead'), u.cache_read_input_tokens],
              [
                t('dashboard.tokenUsageCacheWrite'),
                u.cache_creation_input_tokens,
              ],
            ].map(([label, tokens]) => (
              <span key={String(label)} className={usageMetricClass}>
                <span>{label}</span>
                <span className="trace-tall:hidden"> · </span>
                <span className="trace-tall:text-right trace-tall:break-words">
                  {formatTokenCount(tokens as number)}
                </span>
              </span>
            ))}
            <strong className={usageMetricClass}>
              <span>{t('dashboard.tokenUsageTotalTokens')}</span>
              <span className="trace-tall:hidden"> · </span>
              <span className="trace-tall:text-right trace-tall:break-words">
                {formatTokenCount(u.total_tokens)}
              </span>
            </strong>
            <span className={usageMetricClass}>
              <span className="hidden trace-tall:inline">
                {t('dashboard.tokenUsageCost')}
              </span>
              <strong className="trace-tall:text-right trace-tall:break-words">
                {formatTokenCost(u.cost)} {u.cost?.source}
              </strong>
            </span>
          </div>
        ))}
      </section>
    </div>
  )
}

export function TraceDrawer({
  requestId,
  apiKeyId,
  readOnlyFetch,
  onClose,
  onSelect,
  t,
}: CommonProps & {
  requestId: string
  onClose: () => void
  onSelect: (id: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [trace, setTrace] = useState<RequestTrace | null>()
  const [failed, setFailed] = useState(false)
  const fetchTraces = readOnlyFetch ?? window.electronAPI.fetchRequestTraces
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    setTrace(undefined)
    let current = true
    void fetchTraces({ requestId, apiKeyId })
      .then((data) => {
        if (current) setTrace(data as RequestTrace | null)
      })
      .catch(() => {
        if (current) setTrace(null)
      })
    return () => {
      current = false
      element?.close()
    }
  }, [fetchTraces, requestId, apiKeyId])
  async function download() {
    try {
      const data = await window.electronAPI.fetchRequestTraces({
        requestId,
        apiKeyId,
        export: true,
      })
      if (!data || typeof data !== 'object' || 'detail' in data)
        throw new Error('Export unavailable')
      const link = document.createElement('a')
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      )
      link.download = 'request-diagnostics.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 1000)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-label={t('dashboard.traceDetails')}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      className="fixed inset-y-0 right-0 left-auto m-0 h-full max-h-full w-full max-w-xl overflow-y-auto bg-surface p-0 text-[13px] text-ink shadow-xl outline-none trace-tall:text-[clamp(0.9375rem,1.05dvh,1.25rem)] backdrop:bg-black/30"
    >
      <div className="min-h-full">
        <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-surface p-4 trace-tall:p-5">
          <h2 className="mr-auto text-base font-semibold trace-tall:text-[1.2em]">
            {t('dashboard.traceDetails')}
          </h2>
          {trace && !readOnlyFetch && (
            <button
              className={button}
              type="button"
              onClick={() => void download()}
            >
              {t('dashboard.traceExport')}
            </button>
          )}
          <button
            className={button}
            type="button"
            aria-label={t('dashboard.traceClose')}
            onClick={onClose}
          >
            ×
          </button>
        </header>
        {failed && (
          <div role="alert" className="p-3 text-red-500">
            {t('dashboard.traceExportError')}
          </div>
        )}
        {trace ?
          <TraceBody
            trace={trace}
            readOnly={!!readOnlyFetch}
            onSelect={onSelect}
            t={t}
          />
        : <p className="p-5">
            {t(trace === null ? 'dashboard.traceMissing' : 'dashboard.loading')}
          </p>
        }
      </div>
    </dialog>
  )
}
