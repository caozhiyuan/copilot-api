import { Fragment, useEffect, useState } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'
import { copyTextToClipboard } from '../../lib/browser-compat'
import type { DashboardModel } from './dashboard-format'

function textField(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export default function AvailableModels({
  fetchModels,
  revision,
}: {
  fetchModels: () => Promise<DashboardModel[]>
  revision: number
}) {
  const { t } = useLanguage()
  const [models, setModels] = useState<DashboardModel[] | null>()
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<string>()
  const [copied, setCopied] = useState<string | null>()

  useEffect(() => {
    let active = true
    setModels(undefined)
    setExpanded(undefined)
    setCopied(undefined)
    void fetchModels().then(
      (data) => {
        if (active) setModels(data)
      },
      () => {
        if (active) setModels(null)
      },
    )
    return () => {
      active = false
    }
  }, [fetchModels, revision])

  const search = query.trim().toLowerCase()
  const rows = (models ?? [])
    .map((model) => ({
      model,
      name: textField(model.display_name, model.name),
      vendor: textField(model.owned_by, model.vendor),
    }))
    .filter(({ model, name, vendor }) =>
      [model.id, name, vendor].some((value) =>
        value.toLowerCase().includes(search),
      ),
    )
  return (
    <section className="rounded-xl border border-line bg-surface p-3">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">
          {t('dashboard.availableModels')}
          {models && (
            <span className="ml-2 font-normal text-ink-faint">
              {search ?
                t('webConsole.modelMatches', {
                  count: rows.length,
                  total: models.length,
                })
              : t('dashboard.modelsCount', { n: models.length })}
            </span>
          )}
        </h2>
        <input
          type="search"
          aria-label={t('webConsole.modelSearch')}
          placeholder={t('webConsole.modelSearch')}
          className="w-full rounded-md border border-line bg-canvas px-3 py-1.5 focus:border-accent focus:outline-none sm:w-72"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {copied === null && <p role="alert">{t('webConsole.modelCopyFailed')}</p>}
      {models === null ?
        <p role="alert" className="text-red-600 dark:text-red-400">
          {t('webConsole.modelsFailed')}
        </p>
      : !models ?
        <p role="status">{t('dashboard.loading')}</p>
      : !rows.length ?
        <p className="text-ink-faint">
          {t(models.length ? 'providers.noModels' : 'dashboard.noModels')}
        </p>
      : <div className="overflow-auto rounded-lg border border-line-soft">
          <table className="w-full min-w-[680px] table-fixed text-left">
            <thead className="bg-sunken text-ink-soft">
              <tr>
                <th className="w-[40%] px-3 py-2">
                  {t('providerPricing.modelIdLabel')}
                </th>
                <th className="w-[25%] px-3 py-2">{t('apiKeys.name')}</th>
                <th className="w-[18%] px-3 py-2">
                  {t('webConsole.modelVendor')}
                </th>
                <th className="px-3 py-2">{t('webConsole.modelDetails')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ model, name, vendor }) => (
                <Fragment key={model.id}>
                  <tr className="border-t border-line-soft hover:bg-sunken/50">
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <code className="break-all select-text">
                          {model.id}
                        </code>
                        <button
                          type="button"
                          className="shrink-0 text-accent hover:underline"
                          aria-label={`${t('dashboard.copy')} ${model.id}`}
                          onClick={() =>
                            void copyTextToClipboard(model.id).then(
                              () => setCopied(model.id),
                              () => setCopied(null),
                            )
                          }
                        >
                          {t(
                            copied === model.id ?
                              'auth.copied'
                            : 'dashboard.copy',
                          )}
                        </button>
                      </div>
                    </td>
                    <td className="break-words px-3 py-2">{name || '—'}</td>
                    <td className="break-words px-3 py-2">{vendor || '—'}</td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        className="text-accent hover:underline"
                        aria-expanded={expanded === model.id}
                        onClick={() =>
                          setExpanded(
                            expanded === model.id ? undefined : model.id,
                          )
                        }
                      >
                        {t(
                          expanded === model.id ?
                            'webConsole.hideJson'
                          : 'webConsole.modelJson',
                        )}
                      </button>
                    </td>
                  </tr>
                  {expanded === model.id && (
                    <tr>
                      <td colSpan={4} className="bg-sunken p-3">
                        <pre className="max-h-80 select-text overflow-auto text-xs">
                          {JSON.stringify(model, null, 2)}
                        </pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      }
    </section>
  )
}
