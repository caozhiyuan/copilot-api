import { useState, type ReactNode } from 'react'

import type {
  TokenUsagePeriod,
  TokenUsageUpstreamCredential,
} from '../../../shared/types/ipc'

import type { useTokenUsage } from '../../hooks/useTokenUsage'
import {
  ALL_MODELS_VALUE,
  EMPTY_TOKEN_USAGE_TOTALS,
  getTokenUsagePeriodLabel,
  TOKEN_USAGE_PERIODS,
  type DashboardTranslateFn,
} from './dashboard-format'
import {
  TokenUsageEventRow,
  TokenUsageModelRow,
  TokenUsageSessionRow,
} from './TokenUsageRows'
import { TraceDrawer, TraceList } from './RequestTraces'
import { TokenUsageSummaryMetrics } from './TokenUsageSummaryMetrics'
import { UsageShareButton } from './UsageShareButton'
import { TokenUsageTrendChart } from './TokenUsageTrendChart'
import { CompactSelect } from '../ui/FormControls'
import { InlineLoading, TableSkeleton } from '../ui/LoadingState'

function credentialOptionValue(option: TokenUsageUpstreamCredential): string {
  return JSON.stringify([option.provider, option.credential])
}

function UpstreamCredentialFilter({
  credentials,
  selected,
  onChange,
  t,
}: {
  credentials: TokenUsageUpstreamCredential[]
  selected?: TokenUsageUpstreamCredential
  onChange: (value?: TokenUsageUpstreamCredential) => void
  t: DashboardTranslateFn
}) {
  const value = selected ? credentialOptionValue(selected) : ''
  const available = new Map(
    credentials.map((credential) => [
      credentialOptionValue(credential),
      credential,
    ]),
  )
  if (selected) available.set(value, selected)
  const groups = new Map<string, TokenUsageUpstreamCredential[]>()
  for (const credential of available.values()) {
    const group = groups.get(credential.provider) ?? []
    group.push(credential)
    groups.set(credential.provider, group)
  }

  return (
    <CompactSelect
      aria-label={t('dashboard.upstreamCredential')}
      value={value}
      onChange={(event) => onChange(available.get(event.target.value))}
    >
      <option value="">{t('dashboard.allUpstreamCredentials')}</option>
      {[...groups].map(([provider, options]) => (
        <optgroup key={provider} label={provider}>
          {options.map((option) => (
            <option
              key={option.credential}
              value={credentialOptionValue(option)}
            >
              {option.credential}
            </option>
          ))}
        </optgroup>
      ))}
    </CompactSelect>
  )
}

export function TokenUsagePanel({
  usage,
  keyFilterControl,
  readOnly = false,
  readOnlyFetch,
  t,
}: {
  usage: ReturnType<typeof useTokenUsage>
  keyFilterControl?: ReactNode
  readOnly?: boolean
  readOnlyFetch?: Window['electronAPI']['fetchRequestTraces']
  t: DashboardTranslateFn
}) {
  const {
    apiKeyFilter: { id: apiKeyId },
    tokenUsageDaily: dailyUsage,
    tokenUsageEvents: eventsPage,
    tokenUsageEventsLoading: eventsLoading,
    tokenUsageLoading: loading,
    handleTokenUsageEventsPageChange: onEventsPageChange,
    handleTokenUsageSessionsPageChange: onSessionsPageChange,
    handleTokenUsagePeriodChange: onPeriodChange,
    handleUpstreamCredentialChange: onUpstreamCredentialChange,
    tokenUsagePeriod: period,
    tokenUsageSessionsError: sessionsError,
    tokenUsageSessionsLoading: sessionsLoading,
    tokenUsageSessions: sessionsPage,
    tokenUsage,
    upstreamCredential,
    upstreamCredentials,
  } = usage
  const canViewTraces = !readOnly || !!readOnlyFetch
  const [traceId, setTraceId] = useState<string>()
  const [showTraces, setShowTraces] = useState(false)
  const [trendModel, setTrendModel] = useState(ALL_MODELS_VALUE)
  const [breakdownTab, setBreakdownTab] = useState<'models' | 'sessions'>(
    'models',
  )
  const totals = tokenUsage?.totals ?? EMPTY_TOKEN_USAGE_TOTALS
  const periods = TOKEN_USAGE_PERIODS.map((key) => ({
    key,
    label: getTokenUsagePeriodLabel(t, key),
  }))
  const trendModels = dailyUsage?.byModel ?? tokenUsage?.byModel ?? []
  const selectedTrendModel =
    trendModels.some((model) => model.model === trendModel) ? trendModel : (
      ALL_MODELS_VALUE
    )
  const hasModelRows = Boolean(tokenUsage && tokenUsage.byModel.length > 0)
  const hasEventRows = Boolean(eventsPage && eventsPage.items.length > 0)
  const hasSessionRows = Boolean(sessionsPage && sessionsPage.items.length > 0)

  return (
    <div className="bg-surface border border-line rounded-xl p-3">
      <div className="flex flex-col gap-2 mb-3 sm:flex-row sm:items-center sm:justify-between">
        <h3 className="text-[13px] font-semibold text-ink-faint uppercase tracking-wide">
          {t('dashboard.tokenUsage')}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <CompactSelect
            aria-label={t('dashboard.usagePeriod')}
            value={period}
            onChange={(event) =>
              onPeriodChange(event.target.value as TokenUsagePeriod)
            }
          >
            {periods.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </CompactSelect>
          {keyFilterControl}
          {!readOnly && (
            <UpstreamCredentialFilter
              credentials={upstreamCredentials}
              selected={upstreamCredential}
              onChange={onUpstreamCredentialChange}
              t={t}
            />
          )}
          <UsageShareButton
            key={JSON.stringify([period, apiKeyId, upstreamCredential])}
            summary={
              !loading && tokenUsage?.period === period ? tokenUsage : null
            }
            t={t}
          />
        </div>
      </div>

      <TokenUsageSummaryMetrics
        className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8"
        loading={loading}
        t={t}
        totals={totals}
      />

      {period !== 'today' && (
        <TokenUsageTrendChart
          dailyUsage={dailyUsage}
          loading={loading}
          models={trendModels}
          onModelChange={setTrendModel}
          period={period}
          selectedModel={selectedTrendModel}
          t={t}
        />
      )}

      <div
        id="token-usage-breakdown"
        className="mt-3 overflow-hidden rounded-lg border border-line-soft"
      >
        <div className="flex flex-col gap-1.5 bg-sunken px-2.5 py-1.5 sm:flex-row sm:items-center sm:justify-between">
          <div
            role="tablist"
            aria-label={t('dashboard.tokenUsage')}
            className="flex items-center gap-1"
          >
            <button
              id="token-usage-model-tab"
              type="button"
              role="tab"
              aria-controls="token-usage-breakdown-panel"
              aria-selected={breakdownTab === 'models'}
              onClick={() => setBreakdownTab('models')}
              className={`rounded-md px-2 py-1 text-[13px] transition-colors ${
                breakdownTab === 'models' ?
                  'bg-surface font-semibold text-ink shadow-sm'
                : 'text-ink-faint hover:bg-surface/60 hover:text-ink-soft'
              }`}
            >
              {t('dashboard.tokenUsageModelBreakdown')}
            </button>
            <button
              id="token-usage-session-tab"
              type="button"
              role="tab"
              aria-controls="token-usage-breakdown-panel"
              aria-selected={breakdownTab === 'sessions'}
              onClick={() => setBreakdownTab('sessions')}
              className={`rounded-md px-2 py-1 text-[13px] transition-colors ${
                breakdownTab === 'sessions' ?
                  'bg-surface font-semibold text-ink shadow-sm'
                : 'text-ink-faint hover:bg-surface/60 hover:text-ink-soft'
              }`}
            >
              {t('dashboard.tokenUsageSessionBreakdown')}
            </button>
          </div>
          {breakdownTab === 'models' && tokenUsage && (
            <div className="flex items-center gap-2 text-[13px] text-ink-faint">
              <span>
                {t('dashboard.modelsCount', { n: tokenUsage.byModel.length })}
              </span>
              {loading && <InlineLoading label={t('dashboard.loading')} />}
            </div>
          )}
          {breakdownTab === 'sessions' && sessionsPage && (
            <div className="flex items-center gap-2 text-[13px] text-ink-faint">
              <span>
                {t('dashboard.tokenUsagePage', {
                  page: sessionsPage.page,
                  total: sessionsPage.total_pages,
                })}
              </span>
              <span>
                {t('dashboard.tokenUsageSessionsCount', {
                  n: sessionsPage.total,
                })}
              </span>
              {sessionsLoading && (
                <InlineLoading label={t('dashboard.loading')} />
              )}
              <button
                onClick={() =>
                  onSessionsPageChange(Math.max(1, sessionsPage.page - 1))
                }
                disabled={sessionsLoading || sessionsPage.page <= 1}
                className="h-7 rounded-md border border-line bg-surface px-2 text-[13px] text-ink-soft disabled:opacity-40"
              >
                {t('dashboard.previous')}
              </button>
              <button
                onClick={() =>
                  onSessionsPageChange(
                    Math.min(sessionsPage.total_pages, sessionsPage.page + 1),
                  )
                }
                disabled={
                  sessionsLoading
                  || sessionsPage.page >= sessionsPage.total_pages
                }
                className="h-7 rounded-md border border-line bg-surface px-2 text-[13px] text-ink-soft disabled:opacity-40"
              >
                {t('dashboard.next')}
              </button>
            </div>
          )}
        </div>
        <div
          id="token-usage-breakdown-panel"
          role="tabpanel"
          aria-labelledby={
            breakdownTab === 'models' ?
              'token-usage-model-tab'
            : 'token-usage-session-tab'
          }
          className="min-h-44"
        >
          {breakdownTab === 'models'
            && (loading && !tokenUsage ?
              <TableSkeleton
                heightClass="h-[194px]"
                rows={4}
                label={t('dashboard.loading')}
              />
            : hasModelRows && tokenUsage ?
              <div
                className={`h-[194px] overflow-auto [scrollbar-gutter:stable] ${loading ? 'opacity-60' : ''}`}
              >
                <table className="w-full min-w-[1120px] table-fixed text-left text-[13px]">
                  <thead className="sticky top-0 bg-surface text-ink-faint">
                    <tr className="border-b border-line-soft">
                      <th className="w-[220px] px-2.5 py-1.5 font-semibold">
                        {t('dashboard.tokenUsageModel')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageRequests')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageInput')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageOutput')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageCacheRead')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageCacheWrite')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageCacheHitRate')}
                      </th>
                      <th
                        className="px-2.5 py-1.5 text-right font-semibold"
                        title={t('dashboard.tokenUsageTimingHint')}
                      >
                        {t('dashboard.tokenUsageAverageFirstToken')}
                      </th>
                      <th
                        className="px-2.5 py-1.5 text-right font-semibold"
                        title={t('dashboard.tokenUsageTimingHint')}
                      >
                        {t('dashboard.tokenUsageOutputSpeed')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageTotalTokens')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageTotalCost')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {tokenUsage.byModel.map((model) => (
                      <TokenUsageModelRow key={model.model} model={model} />
                    ))}
                  </tbody>
                </table>
              </div>
            : <div className="px-2.5 py-2 text-[13px] text-ink-faint">
                {t('dashboard.noTokenUsage')}
              </div>)}
          {breakdownTab === 'sessions'
            && (sessionsLoading && !sessionsPage ?
              <TableSkeleton
                heightClass="h-[194px]"
                rows={4}
                label={t('dashboard.loading')}
              />
            : sessionsError ?
              <div
                role="alert"
                className="px-2.5 py-2 text-[13px] text-red-600 dark:text-red-400"
              >
                {t('dashboard.tokenUsageSessionsLoadFailed')}
              </div>
            : hasSessionRows && sessionsPage ?
              <div
                className={`h-[194px] overflow-auto [scrollbar-gutter:stable] ${sessionsLoading ? 'opacity-60' : ''}`}
              >
                <table className="w-full min-w-[960px] table-fixed text-left text-[13px]">
                  <thead className="sticky top-0 bg-surface text-ink-faint">
                    <tr className="border-b border-line-soft">
                      <th className="w-[280px] px-2.5 py-1.5 font-semibold">
                        {t('dashboard.tokenUsageSession')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageRequests')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageInput')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageOutput')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageCacheRead')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageCacheWrite')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageCacheHitRate')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageTotalTokens')}
                      </th>
                      <th className="px-2.5 py-1.5 text-right font-semibold">
                        {t('dashboard.tokenUsageTotalCost')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessionsPage.items.map((session) => (
                      <TokenUsageSessionRow
                        key={session.session_id}
                        session={session}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            : <div className="px-2.5 py-2 text-[13px] text-ink-faint">
                {t('dashboard.noTokenUsage')}
              </div>)}
        </div>
      </div>
      <div className="mt-3 overflow-hidden rounded-lg border border-line-soft">
        <div className="flex flex-col gap-1.5 bg-sunken px-2.5 py-1.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex gap-1 text-[13px] text-ink-soft">
            {!canViewTraces ?
              <span className="px-2 py-1 font-semibold">
                {t('dashboard.tokenUsageEvents')}
              </span>
            : [false, true].map((active) => (
                <button
                  type="button"
                  key={String(active)}
                  aria-pressed={active === showTraces}
                  className={`rounded-md px-2 py-1 ${active === showTraces ? 'bg-surface font-semibold shadow-sm' : 'text-ink-faint'}`}
                  onClick={() => setShowTraces(active)}
                >
                  {t(
                    active ?
                      'dashboard.traceList'
                    : 'dashboard.tokenUsageEvents',
                  )}
                </button>
              ))
            }
          </div>
          {!showTraces && eventsPage && (
            <div className="flex items-center gap-2 text-[13px] text-ink-faint">
              <span>
                {t('dashboard.tokenUsagePage', {
                  page: eventsPage.page,
                  total: eventsPage.total_pages,
                })}
              </span>
              {eventsLoading && (
                <InlineLoading label={t('dashboard.loading')} />
              )}
              <button
                onClick={() =>
                  onEventsPageChange(Math.max(1, eventsPage.page - 1))
                }
                disabled={eventsLoading || eventsPage.page <= 1}
                className="h-7 rounded-md border border-line bg-surface px-2 text-[13px] text-ink-soft disabled:opacity-40"
              >
                {t('dashboard.previous')}
              </button>
              <button
                onClick={() =>
                  onEventsPageChange(
                    Math.min(eventsPage.total_pages, eventsPage.page + 1),
                  )
                }
                disabled={
                  eventsLoading || eventsPage.page >= eventsPage.total_pages
                }
                className="h-7 rounded-md border border-line bg-surface px-2 text-[13px] text-ink-soft disabled:opacity-40"
              >
                {t('dashboard.next')}
              </button>
            </div>
          )}
        </div>
        <div className="min-h-64">
          {showTraces ?
            <TraceList
              key={JSON.stringify([period, apiKeyId])}
              apiKeyId={apiKeyId}
              period={period}
              readOnlyFetch={readOnlyFetch}
              onSelect={setTraceId}
              t={t}
            />
          : eventsLoading && !eventsPage ?
            <TableSkeleton
              heightClass="h-64"
              rows={5}
              label={t('dashboard.loading')}
            />
          : hasEventRows && eventsPage ?
            <div
              className={`h-64 overflow-auto ${eventsLoading ? 'opacity-60' : ''}`}
            >
              <table className="w-full min-w-[1140px] text-left text-[13px]">
                <thead className="sticky top-0 bg-surface text-ink-faint">
                  <tr className="border-b border-line-soft">
                    <th className="px-2.5 py-1.5 font-semibold">
                      {t('dashboard.tokenUsageTime')}
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold">
                      {t('dashboard.tokenUsageUser')}
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold">
                      {t('dashboard.tokenUsageModel')}
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold">
                      {t('dashboard.tokenUsageSession')}
                    </th>
                    <th className="px-2.5 py-1.5 font-semibold">
                      {t('dashboard.tokenUsageTrace')}
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageInput')}
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageOutput')}
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageCacheRead')}
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageCacheWrite')}
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageDuration')}
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageTotalTokens')}
                    </th>
                    <th className="px-2.5 py-1.5 text-right font-semibold">
                      {t('dashboard.tokenUsageTotalCost')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {eventsPage.items.map((event) => (
                    <TokenUsageEventRow
                      key={event.id}
                      event={event}
                      readOnly={readOnly}
                      t={t}
                      onTrace={canViewTraces ? setTraceId : undefined}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          : <div className="px-2.5 py-2 text-[13px] text-ink-faint">
              {t('dashboard.noTokenUsage')}
            </div>
          }
        </div>
      </div>
      {traceId && (
        <TraceDrawer
          key={traceId}
          requestId={traceId}
          apiKeyId={apiKeyId}
          readOnlyFetch={readOnlyFetch}
          onSelect={setTraceId}
          onClose={() => setTraceId(undefined)}
          t={t}
        />
      )}
    </div>
  )
}
