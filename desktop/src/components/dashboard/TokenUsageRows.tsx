import {
  formatCacheHitRate,
  formatLatency,
  formatOutputSpeed,
  formatTokenCost,
  formatTokenCosts,
} from '../../lib/token-usage-format'
import type {
  TokenUsageEventRecord,
  TokenUsageModelSummary,
  TokenUsageSessionSummary,
} from '../../../shared/types/ipc'
import { TokenUsageValueLines } from '../TokenUsageMetric'

import {
  calcTokenTotal,
  formatCellText,
  formatEventTime,
  formatTokenCount,
  type DashboardTranslateFn,
} from './dashboard-format'

export function TokenUsageModelRow({
  model,
}: {
  model: TokenUsageModelSummary
}) {
  return (
    <tr className="border-b border-line-soft last:border-b-0">
      <td className="truncate px-2.5 py-1.5 text-ink" title={model.model}>
        {model.model}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(model.request_count)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(model.input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(model.output_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(model.cache_read_input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(model.cache_creation_input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatCacheHitRate(model)}
      </td>
      <td className="whitespace-nowrap px-2.5 py-1.5 text-right text-ink-soft">
        {formatLatency(model.average_first_token_ms)}
      </td>
      <td className="whitespace-nowrap px-2.5 py-1.5 text-right text-ink-soft">
        {formatOutputSpeed(model.output_tokens_per_second)}
      </td>
      <td className="px-2.5 py-1.5 text-right font-semibold text-ink">
        {formatTokenCount(calcTokenTotal(model))}
      </td>
      <td className="px-2.5 py-1.5 text-right font-semibold text-amber-700 dark:text-amber-400">
        <span className="inline-flex flex-col items-end leading-4">
          <TokenUsageValueLines value={formatTokenCosts(model.costs)} />
        </span>
      </td>
    </tr>
  )
}

export function TokenUsageSessionRow({
  session,
}: {
  session: TokenUsageSessionSummary
}) {
  const sessionId = formatCellText(session.session_id)
  return (
    <tr className="border-b border-line-soft last:border-b-0">
      <td
        className="truncate px-2.5 py-1.5 font-mono text-ink"
        title={sessionId}
      >
        {sessionId}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(session.request_count)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(session.input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(session.output_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(session.cache_read_input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(session.cache_creation_input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatCacheHitRate(session)}
      </td>
      <td className="px-2.5 py-1.5 text-right font-semibold text-ink">
        {formatTokenCount(calcTokenTotal(session))}
      </td>
      <td className="px-2.5 py-1.5 text-right font-semibold text-amber-700 dark:text-amber-400">
        <span className="inline-flex flex-col items-end leading-4">
          <TokenUsageValueLines value={formatTokenCosts(session.costs)} />
        </span>
      </td>
    </tr>
  )
}

export function TokenUsageEventRow({
  event,
  readOnly = false,
  t,
  onTrace,
}: {
  onTrace?: (id: string) => void
  event: TokenUsageEventRecord
  readOnly?: boolean
  t: DashboardTranslateFn
}) {
  const user =
    readOnly && event.source === 'copilot' ?
      'GitHub'
    : formatCellText(event.user_id)
  const credential = readOnly ? undefined : event.upstream_credential
  const total = event.duration_ms
  const review = event.safeguard_duration_ms ?? 0
  const hasReview = total !== null && review > 0 && review <= total
  const main = formatLatency(hasReview ? total - review : total)
  const breakdown =
    hasReview ?
      t('dashboard.tokenUsageDurationBreakdown', {
        main,
        review: formatLatency(review),
        total: formatLatency(total),
      })
    : undefined
  return (
    <tr className="border-b border-line-soft last:border-b-0">
      <td
        className="whitespace-nowrap px-2.5 py-1.5 text-ink-soft"
        title={event.created_at_utc}
      >
        {formatEventTime(event.created_at_ms)}
      </td>
      <td
        className="max-w-[140px] truncate px-2.5 py-1.5 text-ink"
        title={[user, credential].filter(Boolean).join('\n')}
      >
        {user}
        {credential && (
          <div className="truncate text-[11px] text-ink-faint">
            {credential}
          </div>
        )}
      </td>
      <td
        className="max-w-[140px] truncate px-2.5 py-1.5 text-ink"
        title={event.model}
      >
        {event.model}
      </td>
      <td
        className="max-w-[210px] truncate px-2.5 py-1.5 font-mono text-ink-soft"
        title={formatCellText(event.session_id)}
      >
        {formatCellText(event.session_id)}
      </td>
      <td
        className="max-w-[110px] truncate px-2.5 py-1.5 font-mono text-ink-soft"
        title={event.trace_id}
      >
        {event.request_id && onTrace ?
          <button
            className="max-w-full cursor-pointer truncate select-text underline decoration-dotted underline-offset-2"
            title={t('dashboard.traceDetails')}
            type="button"
            onClick={(click) => {
              if (
                click.detail > 0
                && window.getSelection()?.isCollapsed === false
              )
                return
              if (event.request_id) onTrace(event.request_id)
            }}
          >
            {event.trace_id}
          </button>
        : event.trace_id}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(event.input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(event.output_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(event.cache_read_input_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right text-ink-soft">
        {formatTokenCount(event.cache_creation_input_tokens)}
      </td>
      <td
        className="whitespace-nowrap px-2.5 py-1.5 text-right text-ink-soft"
        title={breakdown}
        aria-label={breakdown}
      >
        {main}
        {hasReview && (
          <div className="text-[11px] text-ink-faint">
            🛡 +{formatLatency(review)}
          </div>
        )}
      </td>
      <td className="px-2.5 py-1.5 text-right font-semibold text-ink">
        {formatTokenCount(event.total_tokens)}
      </td>
      <td className="px-2.5 py-1.5 text-right font-semibold text-amber-700 dark:text-amber-400">
        <span className="inline-flex flex-col items-end leading-4">
          <TokenUsageValueLines value={formatTokenCost(event.cost)} />
        </span>
      </td>
    </tr>
  )
}
