import { Fragment, useEffect, useRef, useState } from 'react'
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
  const [models, setModels] = useState<DashboardModel[] | null>()

  useEffect(() => {
    let active = true
    setModels(undefined)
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

  return <ModelTable models={models} />
}

export function ModelDetailsButton({
  models,
  query = '',
}: {
  models: DashboardModel[]
  query?: string
}) {
  const { t } = useLanguage()
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        className="shrink-0 rounded-md border border-line px-2 py-1 text-xs font-medium text-accent hover:bg-sunken"
        onClick={() => {
          setOpen(true)
          dialog.current?.showModal()
        }}
      >
        {t('dashboard.viewModels')}
      </button>
      <dialog
        ref={dialog}
        aria-label={t('dashboard.availableModels')}
        className="m-auto max-h-[90dvh] w-[min(94vw,1000px)] overflow-hidden rounded-xl bg-surface p-0 text-[13px] text-ink shadow-xl backdrop:bg-black/45"
        onClose={() => setOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close()
        }}
      >
        {open && (
          <ModelTable
            models={models}
            initialQuery={query}
            onClose={() => dialog.current?.close()}
          />
        )}
      </dialog>
    </>
  )
}

function ModelTable({
  models,
  initialQuery = '',
  onClose,
}: {
  models: DashboardModel[] | null | undefined
  initialQuery?: string
  onClose?: () => void
}) {
  const { t } = useLanguage()
  const [query, setQuery] = useState(initialQuery)
  const [expanded, setExpanded] = useState<string>()
  const [copied, setCopied] = useState<string | null>()
  useEffect(() => {
    setExpanded(undefined)
    setCopied(undefined)
  }, [models])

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
    <section className="flex max-h-[inherit] flex-col rounded-xl border border-line bg-surface p-3">
      <div className="mb-3 flex shrink-0 flex-wrap items-center gap-3">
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
        {!onClose && models && models.length > 0 && (
          <ModelDetailsButton models={models} query={query} />
        )}
        <input
          type="search"
          aria-label={t('webConsole.modelSearch')}
          placeholder={t('webConsole.modelSearch')}
          className="order-last w-full rounded-md border border-line bg-canvas px-3 py-1.5 focus:border-accent focus:outline-none sm:order-none sm:ml-auto sm:w-72"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {onClose && (
          <button
            type="button"
            className="ml-auto rounded-md border border-line px-3 py-1.5 hover:bg-sunken sm:ml-0"
            onClick={onClose}
          >
            {t('configEditor.close')}
          </button>
        )}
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
            <thead className="sticky top-0 bg-sunken text-ink-soft">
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
