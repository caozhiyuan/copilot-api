import { useEffect, useId, useState } from 'react'
import type { CustomModelDetails } from '@copilot-api/core/types/provider-management'
import { useLanguage } from '../../contexts/LanguageContext'
import { secondaryButtonClass } from '../ui/FormControls'

interface Props {
  models: Record<string, CustomModelDetails>
  selected: string[]
  savedIds: string[]
  pricingLoading: boolean
  onOpen: (id: string) => void
  onRemove: (id: string, deselect: boolean) => void
}

export default function CustomModelsTab({
  models,
  selected,
  savedIds,
  pricingLoading,
  onOpen,
  onRemove,
}: Props) {
  const { t } = useLanguage()
  const title = useId()
  const [removing, setRemoving] = useState<string | null>(null)
  const [deselect, setDeselect] = useState(false)
  useEffect(() => {
    if (!removing) return
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRemoving(null)
    }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [removing])
  const entries = Object.entries(models).sort(([a], [b]) => a.localeCompare(b))
  const target = removing ? models[removing] : undefined
  const action = `shrink-0 px-3 py-1.5 text-xs font-medium ${secondaryButtonClass}`
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h4 className="text-[13px] font-semibold text-ink">
          {t('customModel.tab')} ({entries.length})
        </h4>
        <button type="button" className={action} onClick={() => onOpen('')}>
          {t('customModel.add')}
        </button>
      </div>
      <div className="space-y-2">
        {!entries.length && (
          <p className="rounded-xl border border-dashed border-line px-5 py-10 text-center text-sm text-ink-faint">
            {t('customModel.empty')}
          </p>
        )}
        {entries.map(([id, { fields, catalog }]) => (
          <div
            key={id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-4 py-3"
          >
            <div className="min-w-0 flex-1 basis-44">
              <p className="break-all font-mono text-[13px] font-medium text-ink">
                {id}
              </p>
              <p className="mt-1 break-words text-xs text-ink-faint">
                {[
                  savedIds.includes(id) ?
                    t(`customModel.${catalog}`)
                  : t('customModel.newDraft'),
                  fields.contextWindow?.toLocaleString(),
                  fields.inputModalities?.join(' + '),
                  fields.reasoningEfforts?.join(', '),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                className={action}
                aria-label={`${id}: ${t('providerPricing.edit')}`}
                disabled={pricingLoading}
                onClick={() => onOpen(id)}
              >
                {t('providerPricing.edit')}
              </button>
              <button
                type="button"
                className={`${action} text-red-600 dark:text-red-400`}
                aria-label={`${id}: ${t('customModel.remove')}`}
                onClick={() => {
                  setRemoving(id)
                  setDeselect(selected.includes(id) && catalog === 'missing')
                }}
              >
                {t('customModel.remove')}
              </button>
            </div>
          </div>
        ))}
      </div>
      {target && removing && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
          onClick={(e) => {
            e.stopPropagation()
            setRemoving(null)
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={title}
            className="w-full max-w-md space-y-4 rounded-2xl border border-line bg-surface p-5 text-[13px] text-ink-soft shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3
              id={title}
              className="break-all text-base font-semibold text-ink"
            >
              {t('customModel.remove')} · {removing}
            </h3>
            {savedIds.includes(removing) ?
              <>
                <p>{t('customModel.removeBody')}</p>
                <p>{t(`customModel.${target.catalog}Hint`)}</p>
              </>
            : <p>{t('customModel.discardBody')}</p>}
            {selected.includes(removing) && target.catalog !== 'listed' && (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={deselect}
                  onChange={(e) => setDeselect(e.target.checked)}
                />
                {t('customModel.deselect')}
              </label>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className={action}
                onClick={() => setRemoving(null)}
              >
                {t('providers.cancel')}
              </button>
              <button
                type="button"
                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
                onClick={() => {
                  onRemove(removing, deselect)
                  setRemoving(null)
                }}
              >
                {t('customModel.remove')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
