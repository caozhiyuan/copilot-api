import { expect, test } from 'bun:test'
import { act, createElement } from 'react'
import { translate, type LocaleKey } from '../shared/locales'
import type { TokenUsageSummary } from '../shared/types/ipc'
import {
  usageCardData,
  drawUsageCard,
} from '../src/components/dashboard/usage-share-card'
import { UsageShareButton } from '../src/components/dashboard/UsageShareButton'
import { createTestDom } from './helpers/dom'

const t = (key: LocaleKey) => translate(key, 'en')
const totals = {
  request_count: 23,
  total_tokens: 50,
  input_tokens: 20,
  output_tokens: 15,
  cache_read_input_tokens: 10,
  cache_creation_input_tokens: 5,
  costs: [
    { currency: 'USD', amount: 0.5, total_cost_nanos: 500000000 },
    { currency: 'CNY', amount: 1, total_cost_nanos: 1000000000 },
  ],
}
const summary: TokenUsageSummary = {
  period: 'last_7_days',
  range: { start_ms: 0, end_ms: 1, start_utc: '', end_utc: '' },
  totals,
  byModel: ['C', 'A', 'B', 'E', 'D'].map((model, i) => ({
    ...totals,
    model,
    request_count: [8, 3, 3, 0, 9][i],
    average_first_token_ms: null,
    output_tokens_per_second: null,
  })),
  upstreamCredentials: [
    { provider: 'synthetic', credential: 'not-for-export' },
  ],
}
test('exports only scoped totals and three most requested models without sorting the source', () => {
  const card = usageCardData(summary, t)
  expect(card.models).toEqual([
    ['D', 9],
    ['C', 8],
    ['A', 3],
  ])
  expect(summary.byModel[0].model).toBe('C')
  expect(card.costs).toEqual(['$0.500000', '¥1.000000'])
  expect(card.metrics.map((x) => x[1])).toEqual([20, 15, 10, 5])
  expect(card.hero[1]).toBe(50)
  expect(card.period).toBe(t('dashboard.tokenUsagePeriodLast7Days'))
  expect(JSON.stringify(card)).not.toContain('not-for-export')
  expect(
    usageCardData(
      { ...summary, totals: { ...totals, costs: [] }, byModel: [] },
      t,
    ).costs,
  ).toEqual(['—'])
})

test('compacts only overflowing counts and truncates long model IDs', () => {
  const drawn: string[] = []
  const context = {
    fillRect: () => {},
    fillText: (text: string) => drawn.push(text),
    measureText: (text: string) => ({ width: text.length * 22 }),
  }
  const canvas = { getContext: () => context } as unknown as HTMLCanvasElement
  const card = usageCardData(summary, t)
  card.requests[1] = 10_000_000
  card.metrics[0][1] = 120_000_000_000
  card.hero[1] = 120_000_000_000
  card.models[0] = ['long-model-name-'.repeat(70), 9_000_000]
  drawUsageCard(canvas, card, true)
  expect(drawn).toContain('10M')
  expect(drawn).toContain('120B')
  expect(drawn).toContain('9M')
  expect(drawn).toContain((120_000_000_000).toLocaleString())
  const truncated = drawn.filter((x) => x.endsWith('…'))
  expect(truncated).toHaveLength(1)
  expect(truncated[0]).toStartWith('long-model-name-')
  expect(drawn).toContain('caozhiyuan.github.io/copilot-api')
  expect(() =>
    drawUsageCard(
      { getContext: () => null } as unknown as HTMLCanvasElement,
      card,
      false,
    ),
  ).toThrow()
})

test('disables empty/loading reports, previews aggregate data and offers download when clipboard is unavailable', async () => {
  const dom = await createTestDom()
  let downloads = 0
  try {
    const ctx = {
      fillRect: () => {},
      fillText: () => {},
      measureText: () => ({ width: 20 }),
    }
    Object.defineProperty(dom.win.HTMLCanvasElement.prototype, 'getContext', {
      value: () => ctx,
    })
    Object.defineProperty(dom.win.HTMLCanvasElement.prototype, 'toBlob', {
      value: (cb: (blob: Blob) => void) =>
        cb(new Blob(['x'], { type: 'image/png' })),
    })
    Object.defineProperty(dom.win.HTMLAnchorElement.prototype, 'click', {
      value: () => {
        downloads++
      },
    })
    const render = (report: TokenUsageSummary | null) =>
      act(async () => {
        dom.root.render(createElement(UsageShareButton, { t, summary: report }))
      })
    const click = (label: string) =>
      act(async () => {
        const el = Array.from(dom.container.querySelectorAll('button')).find(
          (x) => x.textContent === label,
        )
        expect(el).toBeDefined()
        el?.click()
      })
    await render(null)
    expect(dom.container.querySelector('button')?.disabled).toBe(true)
    await render({ ...summary, totals: { ...totals, request_count: 0 } })
    expect(dom.container.querySelector('button')?.disabled).toBe(true)
    await render(summary)
    await click('Generate share image')
    expect(dom.container.querySelector('dialog')).not.toBeNull()
    expect(
      dom.container.querySelector('canvas')?.getAttribute('aria-label'),
    ).toContain('Estimated cost')
    await click('Copy PNG')
    expect(dom.container.querySelector('[role=status]')?.textContent).toContain(
      'Download',
    )
    await click('Download PNG')
    expect(downloads).toBe(1)
    await click('Close')
    expect(dom.container.querySelector('dialog')).toBeNull()
  } finally {
    await act(async () => dom.root.unmount())
    await dom.cleanup()
  }
})
