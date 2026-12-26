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
    extraCostsLabel: t('dashboard.shareExtraCurrencies'),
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

export const SHARE_STYLES = ['modern', 'github', 'minimal'] as const
export type ShareStyle = (typeof SHARE_STYLES)[number]

const palettes = {
  modern: {
    background: '#1e1b4b',
    end: '#312e81',
    surface: '#37346b',
    ink: '#ffffff',
    muted: '#d0d5f2',
    accent: '#a5b4fc',
    line: '#5c588d',
    bar: '#a5b4fc',
    font: 'system-ui, sans-serif',
    radius: 18,
  },
  github: {
    background: '#0d1117',
    end: '#0d1117',
    surface: '#161b22',
    ink: '#f0f6fc',
    muted: '#b1bac4',
    accent: '#56d364',
    line: '#30363d',
    bar: '#3fb950',
    font: 'ui-monospace, "SFMono-Regular", Consolas, monospace',
    radius: 6,
  },
  minimal: {
    background: '#ffffff',
    end: '#ffffff',
    surface: '#f5f6f8',
    ink: '#111827',
    muted: '#4b5563',
    accent: '#1d4ed8',
    line: '#dce1e8',
    bar: '#1d4ed8',
    font: 'system-ui, sans-serif',
    radius: 4,
  },
}

export function requestShare(count: number, total: number) {
  return total > 0 ? Math.min(1, Math.max(0, count / total)) : 0
}

export function drawUsageCard(
  canvas: HTMLCanvasElement,
  data: ReturnType<typeof usageCardData>,
  style: ShareStyle = 'modern',
) {
  const {
    background,
    end,
    surface,
    ink,
    muted,
    accent,
    line,
    bar,
    font,
    radius,
  } = palettes[style]
  canvas.width = 1200
  canvas.height = 675
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas unavailable')
  const ctx = context
  const numbers = style === 'github' ? accent : ink
  const gradient = ctx.createLinearGradient(0, 0, 1200, 675)
  gradient.addColorStop(0, background)
  gradient.addColorStop(1, end)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  function text(
    value: string | number,
    x: number,
    y: number,
    size: number,
    color = ink,
    weight = 500,
    width = 1096,
    ellipsize = false,
  ) {
    ctx.fillStyle = color
    ctx.font = `${weight} ${size}px ${font}`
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

  function panel(x: number, y: number, w: number, h: number) {
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, radius)
    ctx.fillStyle = surface
    ctx.fill()
    ctx.strokeStyle = line
    ctx.stroke()
  }
  function divider(y: number) {
    ctx.fillStyle = line
    ctx.fillRect(52, y, 1096, 1)
  }
  function right(
    value: string | number,
    x: number,
    y: number,
    size: number,
    color = ink,
    weight = 500,
    width?: number,
  ) {
    ctx.textAlign = 'right'
    text(value, x, y, size, color, weight, width)
    ctx.textAlign = 'left'
  }

  text(data.title, 52, 70, 40, ink, 700)
  right(data.period, 1148, 68, 24, muted, 600, 360)
  divider(94)
  panel(52, 116, 464, 158)
  panel(530, 116, 232, 158)
  panel(776, 116, 372, 158)
  text(data.hero[0], 76, 156, 22, muted, 600)
  text(data.hero[1], 76, 226, 68, style === 'minimal' ? ink : accent, 750, 416)
  text(data.requests[0], 552, 156, 22, muted, 600)
  text(data.requests[1], 552, 225, 44, numbers, 700, 188)
  text(data.costLabel, 798, 156, 22, muted, 600)
  const costs =
    data.costs.length > 8 ?
      [
        ...data.costs.slice(0, 7),
        `+${data.costs.length - 7} ${data.extraCostsLabel}`,
      ]
    : data.costs
  const columns = costs.length > 4 ? 2 : 1
  const step = costs.length > 2 ? 22 : 36
  costs.forEach((cost, i) =>
    text(
      cost,
      798 + (i % columns) * 166,
      (costs.length > 2 ? 181 : 211) + Math.floor(i / columns) * step,
      costs.length > 2 ? 19 : 31,
      numbers,
      650,
      columns === 2 ? 160 : 328,
    ),
  )

  // Secondary counters remain separate; cached tokens are not relabelled as uncached input.
  data.metrics.forEach(([label, value], i) => {
    const x = 52 + i * 278
    text(label, x + 12, 316, 19, muted, 600, 254)
    text(value, x + 12, 351, 27, numbers, 650, 254)
  })
  divider(377)
  text(data.modelLabel, 52, 416, 23, ink, 650)
  data.models.forEach(([name, count], i) => {
    const y = 463 + i * 50
    text(name, 52, y, 24, ink, 600, 435, true)
    const fraction = requestShare(count, data.requests[1])
    ctx.fillStyle = line
    ctx.fillRect(516, y - 16, 360, 12)
    ctx.fillStyle = bar
    ctx.fillRect(516, y - 16, 360 * fraction, 12)
    right(count, 1030, y, 23, numbers, 600, 137)
    right(`${(fraction * 100).toFixed(1)}%`, 1148, y, 23, accent, 650, 106)
  })
  divider(616)
  text('copilot-api', 52, 655, 22, accent, 750)
  right('caozhiyuan.github.io/copilot-api', 1148, 655, 19, muted)
}
