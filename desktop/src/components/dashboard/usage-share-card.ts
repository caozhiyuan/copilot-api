import type { TokenUsageSummary } from '../../../shared/types/ipc'
import { formatTokenCosts } from '../../lib/token-usage-format'
import {
  formatCompactTokenCount,
  formatTokenCount,
  getTokenUsagePeriodLabel,
  type DashboardTranslateFn,
} from './dashboard-format'

function count(label: string, value: number): [string, number] {
  return [label, value]
}

// Export an allowlist of aggregate display values, never the filter or source records.
export function usageCardData(
  summary: TokenUsageSummary,
  t: DashboardTranslateFn,
) {
  const { totals } = summary
  return {
    title: t('dashboard.shareTitle'),
    period: getTokenUsagePeriodLabel(t, summary.period),
    hero: count(t('dashboard.tokenUsageTotalTokens'), totals.total_tokens),
    requests: count(t('dashboard.tokenUsageRequests'), totals.request_count),
    metrics: [
      count(t('dashboard.tokenUsageInput'), totals.input_tokens),
      count(t('dashboard.tokenUsageOutput'), totals.output_tokens),
      count(t('dashboard.tokenUsageCacheRead'), totals.cache_read_input_tokens),
      count(
        t('dashboard.tokenUsageCacheWrite'),
        totals.cache_creation_input_tokens,
      ),
    ],
    costs: formatTokenCosts(totals.costs),
    costLabel: t('dashboard.shareEstimatedCost'),
    modelLabel: t('dashboard.shareTopModels'),
    models: [...summary.byModel]
      .filter((item) => item.request_count > 0)
      .sort(
        (a, b) =>
          b.request_count - a.request_count || a.model.localeCompare(b.model),
      )
      .slice(0, 3)
      .map((item) => count(item.model, item.request_count)),
  }
}

export function drawUsageCard(
  canvas: HTMLCanvasElement,
  data: ReturnType<typeof usageCardData>,
  dark: boolean,
) {
  const ink = dark ? '#f4faf8' : '#142c27'
  const muted = dark ? '#adcbc2' : '#45665c'
  const accent = dark ? '#8ce8bc' : '#146c48'
  const line = dark ? '#365049' : '#c9dcd3'
  const costY = 365
  const modelsY = costY + 45 + 33 * data.costs.length
  const footerY = modelsY + 44 + 44 * data.models.length
  canvas.width = 900
  canvas.height = footerY + 65
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas unavailable')
  ctx.fillStyle = dark ? '#142520' : '#f2f8f4'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  function text(
    value: string | number,
    x: number,
    y: number,
    size: number,
    color = ink,
    weight = 500,
    width = 770,
    ellipsize = false,
  ) {
    if (!ctx) return
    ctx.fillStyle = color
    ctx.font = `${weight} ${size}px system-ui, sans-serif`
    let label = typeof value === 'number' ? formatTokenCount(value) : value
    if (typeof value === 'number' && ctx.measureText(label).width > width) {
      label = formatCompactTokenCount(value)
    } else if (ellipsize && ctx.measureText(label).width > width) {
      let low = 0
      let high = label.length
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (ctx.measureText(label.slice(0, mid) + '…').width <= width) low = mid
        else high = mid - 1
      }
      label = label.slice(0, low) + '…'
    }
    ctx.fillText(label, x, y, width)
  }
  function divider(y: number) {
    if (!ctx) return
    ctx.fillStyle = line
    ctx.fillRect(42, y, 816, 1)
  }
  text('copilot-api', 42, 48, 23, accent, 700)
  ctx.textAlign = 'right'
  text(data.period, 858, 48, 22, muted)
  ctx.textAlign = 'left'
  divider(72)
  text(data.title, 42, 119, 37, ink, 700)
  text(data.hero[0], 42, 175, 23, muted)
  text(data.hero[1], 42, 248, 66, ink, 700, 595)
  ctx.textAlign = 'right'
  text(data.requests[0], 858, 175, 23, muted)
  text(data.requests[1], 858, 245, 40, ink, 650, 205)
  ctx.textAlign = 'left'
  data.metrics.forEach(([label, value], i) => {
    const x = 42 + i * 205
    text(label, x, 298, 19, muted, 500, 190)
    text(value, x, 335, 26, ink, 650, 191)
  })
  divider(costY)
  text(data.costLabel, 42, costY + 40, 22, muted)
  ctx.textAlign = 'right'
  data.costs.forEach((cost, i) =>
    text(cost, 858, costY + 40 + 33 * i, 25, ink, 650, 470),
  )
  ctx.textAlign = 'left'
  text(data.modelLabel, 42, modelsY + 10, 22, muted)
  data.models.forEach(([name, count], i) => {
    const y = modelsY + 50 + 44 * i
    text(name, 42, y, 25, ink, 600, 600, true)
    ctx.textAlign = 'right'
    text(count, 858, y, 24, accent, 650, 176)
    ctx.textAlign = 'left'
  })
  divider(footerY)
  text('caozhiyuan.github.io/copilot-api', 42, footerY + 40, 19, muted)
}
