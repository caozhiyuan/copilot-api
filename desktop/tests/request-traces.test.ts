import { expect, test, mock } from 'bun:test'
import { act, createElement } from 'react'
import type { RequestTrace } from '@copilot-api/core/types/token-usage'
import { createTestDom } from './helpers/dom'
import { translate, type LocaleKey } from '../shared/locales'
import { tracePath, type TraceQuery } from '../shared/token-usage-filters'
import {
  TraceList,
  TraceDrawer,
} from '../src/components/dashboard/RequestTraces'
import { TokenUsageEventRow } from '../src/components/dashboard/TokenUsageRows'
import type { TokenUsageEventRecord } from '../shared/types/ipc'

const id = '11111111-2222-4333-8444-555555555555'
const trace: RequestTrace = {
  request_id: id,
  trace_id: 'test-trace',
  created_at_ms: 1234,
  requested_model: 'team',
  actual_model: 'gpt',
  provider_name: 'fallback',
  outcome: 'completed',
  status: 200,
  first_token_ms: 1400,
  duration_ms: 5200,
  attempt_count: 2,
  detail: {
    version: 1,
    client: 'Claude Code',
    protocol: 'messages',
    stream: true,
    safeguardStartMs: 2900,
    safeguardMs: 1100,
    safeguardRequestId: '22222222-2222-4333-8444-555555555555',
    mapping: { source: 'team', targets: ['primary', 'fallback'] },
    attempts: [
      {
        provider: 'primary',
        model: 'opus',
        status: 429,
        startMs: 0,
        durationMs: 40,
        protocol: 'messages',
        failure: 'rate_limit',
        cooldownMs: 800,
        retry: 'model',
      },
      {
        provider: 'fallback',
        model: 'gpt',
        status: 200,
        startMs: 50,
        durationMs: 400,
        protocol: 'responses',
        transport: 'websocket',
        account: 'key:test',
      },
    ],
  },
  usage: [
    {
      model: 'gpt',
      input_tokens: 51,
      output_tokens: 19,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 4,
      total_tokens: 70,
      output_tokens_per_second: 5,
      cost: {
        amount: 0.02,
        currency: 'USD',
        source: 'estimate',
        total_cost_nanos: 20000000,
      },
    },
  ],
}

const t = (key: LocaleKey) => translate(key, 'en')
test('trace URLs keep key filters encoded and accept only request IDs', () => {
  expect(
    tracePath({
      period: 'last_7_days',
      apiKeyId: 'a&b',
      traceId: 'test',
      outcome: 'error',
      page: 3,
    }),
  ).toBe(
    '/admin/token-usage/traces?api_key_id=a%26b&period=last_7_days&page=3&trace_id=test&outcome=error',
  )
  expect(tracePath({ requestId: id, export: true })).toBe(
    '/admin/token-usage/traces/' + id + '?export=1',
  )
  expect(() => tracePath({ requestId: '../auth' })).toThrow()
  expect(tracePath({})).toContain('period=today&page=1')
  expect(
    tracePath({ requestId: id, apiKeyId: 'other', export: true }, true),
  ).toBe('/token-usage/traces/' + id + '?')
})

test('trace history, pagination, search, details, usage and export', async () => {
  const { root, container, cleanup } = await createTestDom()
  let missing = false
  const fetchRequestTraces = mock(async (query: TraceQuery) => {
    if (missing) return null
    if (query.export) return { redacted: true }
    if (query.requestId) return trace
    return { items: [trace], total: 22 }
  })
  Object.assign(window, { electronAPI: { fetchRequestTraces } })
  const select = mock((_id: string) => {})
  const close = mock(() => {})
  const click = async (label: string) => {
    const button = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === label,
    )
    expect(button).toBeTruthy()
    await act(async () => {
      button?.click()
    })
  }
  try {
    await act(async () => {
      root.render(
        createElement(TraceList, {
          period: 'today',
          apiKeyId: 'abc',
          onSelect: select,
          t,
        }),
      )
    })
    expect(container.textContent).toContain('test-trace')
    const historyRow = container.querySelector<HTMLTableRowElement>('tbody tr')!
    await act(async () => {
      historyRow.click()
      for (const cell of historyRow.querySelectorAll('td')) cell.click()
    })
    expect(select).not.toHaveBeenCalled()
    const historyTrace = historyRow.querySelector('button')!
    const historySelection = window.getSelection()!
    const historyRange = document.createRange()
    historyRange.selectNodeContents(historyTrace)
    historySelection.addRange(historyRange)
    expect(historySelection.toString()).toBe('test-trace')
    await act(async () => {
      historyTrace.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      )
    })
    expect(select).not.toHaveBeenCalled()
    historySelection.removeAllRanges()
    await act(async () => {
      historyTrace.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      )
    })
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith(id)
    await click(t('dashboard.next'))
    expect(fetchRequestTraces.mock.calls.at(-1)?.[0].page).toBe(2)
    await click(t('dashboard.previous'))
    const input = container.querySelector('input')!
    input.value = '  target  '
    await click(t('dashboard.traceReload'))
    expect(fetchRequestTraces.mock.calls.at(-1)?.[0]).toMatchObject({
      traceId: 'target',
      page: 1,
      apiKeyId: 'abc',
    })
    const pick = container.querySelector('select')!
    pick.value = 'error'
    await act(async () => {
      pick.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(fetchRequestTraces.mock.calls.at(-1)?.[0].outcome).toBe('error')
    await act(async () => {
      root.render(
        createElement(TraceDrawer, {
          requestId: id,
          apiKeyId: 'abc',
          t,
          onClose: close,
          onSelect: select,
        }),
      )
    })
    expect(container.querySelector('dialog')?.className).toContain(
      'outline-none',
    )
    for (const value of [
      'rate_limit',
      'WEBSOCKET',
      'key:test',
      '5.0 tok/s',
      'estimate',
      'Claude Code',
      'fallback',
      'messages',
    ]) {
      expect(container.textContent).toContain(value)
    }
    expect(container.textContent).toContain('Safeguard review1.10 s')
    expect(container.textContent).toContain('Generation2.70 s')
    expect(container.textContent).toContain(
      t('dashboard.tokenUsageDuration') + '5.20 s',
    )
    await click(t('dashboard.traceOpenSafeguard'))
    expect(select).toHaveBeenCalledWith(trace.detail.safeguardRequestId!)
    await click(t('dashboard.traceExport'))
    expect(fetchRequestTraces.mock.calls.at(-1)?.[0]).toMatchObject({
      requestId: id,
      export: true,
    })
    missing = true
    await click(t('dashboard.traceExport'))
    expect(container.textContent).toContain(t('dashboard.traceExportError'))
    await click('×')
    expect(close).toHaveBeenCalledTimes(1)
    await act(async () => {
      root.render(
        createElement(TraceDrawer, {
          requestId: id,
          key: 'expired',
          t,
          onClose: close,
          onSelect: select,
        }),
      )
    })
    expect(container.textContent).toContain(t('dashboard.traceMissing'))
    const event = {
      ...trace,
      ...trace.usage[0],
      user_id: 'user',
      session_id: 'session',
      created_at_utc: 'date',
    } as unknown as TokenUsageEventRecord
    await act(async () => {
      root.render(
        createElement(
          'table',
          null,
          createElement(
            'tbody',
            null,
            createElement(TokenUsageEventRow, { event, t, onTrace: select }),
          ),
        ),
      )
    })
    const eventRow = container.querySelector('tr')!
    await act(async () => {
      eventRow.click()
      for (const cell of eventRow.querySelectorAll('td')) cell.click()
    })
    expect(select).toHaveBeenCalledTimes(2)

    const traceButton = eventRow.querySelector('button')!
    const selection = window.getSelection()!
    const range = document.createRange()
    range.selectNodeContents(traceButton)
    selection.addRange(range)
    expect(selection.toString()).toBe('test-trace')
    await act(async () => {
      traceButton.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      )
    })
    expect(select).toHaveBeenCalledTimes(2)
    await click('test-trace')
    expect(select).toHaveBeenCalledTimes(3)
    selection.removeAllRanges()
    await act(async () => {
      traceButton.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      )
    })
    expect(select).toHaveBeenCalledTimes(4)
  } finally {
    await act(async () => {
      root.unmount()
    })
    await cleanup()
  }
})

test.each([
  [null, undefined, '—'],
  [1000, 500, '3.60 s'],
  [1000, undefined, '3.10 s'],
] as const)(
  'review timing with first token %s and start %s',
  async (first, start, generation) => {
    const { root, container, cleanup } = await createTestDom()
    Object.assign(window, {
      electronAPI: {
        fetchRequestTraces: async () => ({
          ...trace,
          first_token_ms: first,
          detail: {
            ...trace.detail,
            stream: first !== null,
            safeguardStartMs: start,
            safeguardRequestId: undefined,
          },
        }),
      },
    })
    try {
      await act(async () => {
        root.render(
          createElement(TraceDrawer, {
            requestId: id,
            onClose: () => {},
            onSelect: () => {},
            t,
          }),
        )
      })
      expect(container.textContent).toContain('Generation' + generation)
      expect(container.textContent).toContain('Safeguard review1.10 s')
      expect(container.textContent).not.toContain(
        t('dashboard.traceOpenSafeguard'),
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
      await cleanup()
    }
  },
)

test('read-only history shows usage models without disclosing routing', async () => {
  const { root, container, cleanup } = await createTestDom()
  const readOnlyFetch = async () => ({
    items: [
      { ...trace, usage_models: ['gpt', 'opus'] },
      { ...trace, request_id: 'missing' },
    ],
    total: 2,
  })
  try {
    await act(async () => {
      root.render(
        createElement(TraceList, {
          period: 'today',
          readOnlyFetch,
          onSelect: () => {},
          t,
        }),
      )
    })
    const column = [...container.querySelectorAll('th')].findIndex(
      (th) => th.textContent === t('dashboard.tokenUsageModel'),
    )
    const rows = container.querySelectorAll('tbody tr')
    expect(rows[0].children[column].textContent).toBe('gpt / opus')
    expect(rows[1].children[column].textContent).toBe('—')
    expect(container.textContent).not.toContain('team')
    expect(container.textContent).not.toContain('fallback')
  } finally {
    await act(async () => root.unmount())
    await cleanup()
  }
})

test('read-only drawer shows event models and omits routing and export', async () => {
  const { root, container, cleanup } = await createTestDom()
  const readOnlyFetch = mock(async (_query: TraceQuery) => ({
    ...trace,
    requested_model: null,
    actual_model: null,
    provider_name: null,
    detail: {
      ...trace.detail,
      mapping: undefined,
      attempts: [{ startMs: 5, durationMs: 20, status: 200 }],
    },
    usage: ['gpt', 'opus', 'gpt'].map((model) => ({
      ...trace.usage[0],
      model,
    })),
  }))
  const select = mock((_id: string) => {})
  try {
    await act(async () => {
      root.render(
        createElement(TraceDrawer, {
          requestId: id,
          onClose: () => {},
          onSelect: select,
          readOnlyFetch,
          t,
        }),
      )
    })
    expect(readOnlyFetch).toHaveBeenCalledWith({
      requestId: id,
      apiKeyId: undefined,
    })
    expect(container.textContent).not.toContain(t('dashboard.traceExport'))
    expect(container.textContent).not.toContain(t('dashboard.traceActual'))
    expect(container.textContent).toContain('Model · gpt / opus')
    expect(
      [...container.querySelectorAll('section strong')].map(
        (el) => el.textContent,
      ),
    ).toContain('opus')
    expect(container.textContent).toContain('Safeguard review1.10 s')
    const open = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === t('dashboard.traceOpenSafeguard'),
    )
    await act(async () => open!.click())
    expect(select).toHaveBeenCalledWith(trace.detail.safeguardRequestId!)
  } finally {
    await act(async () => root.unmount())
    await cleanup()
  }
})
