import {
  useEffect,
  useId,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  BUILTIN_EXCHANGE_CURRENCIES,
  DEFAULT_EXCHANGE_RATES,
  isValidExchangeRate,
  normalizeCurrencyCode,
  sanitizeConfiguredExchangeRates,
  type ExchangeRatesConfig,
} from '@copilot-api/core/currency'
import { useLanguage } from '../contexts/LanguageContext'
import { primaryButtonClass } from '../lib/button-styles'
import { formFieldClass, secondaryButtonClass } from './ui/FormControls'

interface CustomRateRow {
  code: string
  rate: string
}

interface ExchangeRatesModalProps {
  exchangeRates: ExchangeRatesConfig
  inUseCurrencies?: ReadonlySet<string>
  onSaved: (nextRates: ExchangeRatesConfig) => void | Promise<void>
  onSync?: (persistedRates: ExchangeRatesConfig) => void
  onClose: () => void
}

const BUILTIN_SET = new Set<string>(BUILTIN_EXCHANGE_CURRENCIES)

function toBuiltinInputs(rates: ExchangeRatesConfig): Record<string, string> {
  return Object.fromEntries(
    BUILTIN_EXCHANGE_CURRENCIES.map((code) => [
      code,
      rates[code] !== undefined ? String(rates[code]) : '',
    ]),
  )
}

function toCustomRows(rates: ExchangeRatesConfig): CustomRateRow[] {
  return Object.entries(rates)
    .filter(([code]) => code !== 'USD' && !BUILTIN_SET.has(code))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, rate]) => ({ code, rate: String(rate) }))
}

function serializeDraft(
  builtinInputs: Record<string, string>,
  rows: CustomRateRow[],
): string {
  return JSON.stringify([
    BUILTIN_EXCHANGE_CURRENCIES.map((code) =>
      (builtinInputs[code] ?? '').trim(),
    ),
    rows.map((row) => [row.code, row.rate.trim()]),
  ])
}

export default function ExchangeRatesModal({
  exchangeRates,
  inUseCurrencies,
  onSaved,
  onSync,
  onClose,
}: ExchangeRatesModalProps) {
  const { t } = useLanguage()
  const titleId = useId()
  const initialBuiltins = toBuiltinInputs(exchangeRates)
  const initialCustomRows = toCustomRows(exchangeRates)
  const [builtinInputs, setBuiltinInputs] =
    useState<Record<string, string>>(initialBuiltins)
  const [customRows, setCustomRows] =
    useState<CustomRateRow[]>(initialCustomRows)
  const [newCode, setNewCode] = useState('')
  const [newRate, setNewRate] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose, saving])

  const initialSnapshot = serializeDraft(initialBuiltins, initialCustomRows)
  const hasPendingNewCurrency = Boolean(newCode.trim() || newRate.trim())
  const isDirty =
    serializeDraft(builtinInputs, customRows) !== initialSnapshot
    || hasPendingNewCurrency

  const validateNewCurrencyEntry = (): {
    code: string
    rate: number
  } | null => {
    const code = normalizeCurrencyCode(newCode)
    if (!code || code === 'USD') {
      setError(t('apiKeys.invalidCurrencyCode'))
      return null
    }
    if (BUILTIN_SET.has(code) || customRows.some((row) => row.code === code)) {
      setError(t('apiKeys.duplicateCurrency', { currency: code }))
      return null
    }
    const trimmedRate = newRate.trim()
    const parsedRate = Number(trimmedRate)
    if (!trimmedRate || !isValidExchangeRate(parsedRate)) {
      setError(t('apiKeys.invalidExchangeRate'))
      return null
    }
    return { code, rate: parsedRate }
  }

  const handleAddCurrency = () => {
    const entry = validateNewCurrencyEntry()
    if (!entry) return
    setCustomRows((prev) =>
      [...prev, { code: entry.code, rate: newRate.trim() }].sort((a, b) =>
        a.code.localeCompare(b.code),
      ),
    )
    setNewCode('')
    setNewRate('')
    setError('')
  }

  const handleNewCurrencyKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    handleAddCurrency()
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return

    const nextRates: ExchangeRatesConfig = {}
    for (const code of BUILTIN_EXCHANGE_CURRENCIES) {
      const trimmed = (builtinInputs[code] ?? '').trim()
      if (!trimmed) continue
      const parsed = Number(trimmed)
      if (!isValidExchangeRate(parsed)) {
        setError(t('apiKeys.invalidExchangeRate'))
        return
      }
      nextRates[code] = parsed
    }

    for (const row of customRows) {
      const trimmedRate = row.rate.trim()
      const parsedRate = Number(trimmedRate)
      if (!trimmedRate || !isValidExchangeRate(parsedRate)) {
        setError(t('apiKeys.invalidExchangeRate'))
        return
      }
      nextRates[row.code] = parsedRate
    }

    if (hasPendingNewCurrency) {
      const pending = validateNewCurrencyEntry()
      if (!pending) return
      nextRates[pending.code] = pending.rate
    }

    setSaving(true)
    setError('')
    try {
      const saved = await window.electronAPI.saveServerKeys({
        exchangeRates: Object.keys(nextRates).length > 0 ? nextRates : null,
      })
      const persisted = sanitizeConfiguredExchangeRates(saved.exchangeRates)
      await onSaved(persisted)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('apiKeys.saveError'))
      try {
        const latest = await window.electronAPI.getServerKeys()
        onSync?.(sanitizeConfiguredExchangeRates(latest.exchangeRates))
      } catch {
        /* Preserve the editable draft. */
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(event) => void handleSubmit(event)}
        onClick={(event) => event.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line-soft px-5 py-3.5">
          <div>
            <h3 id={titleId} className="text-base font-semibold text-ink">
              {t('apiKeys.exchangeRatesTitle')}
            </h3>
            <p className="mt-0.5 text-xs text-ink-faint">
              {t('apiKeys.exchangeRatesSubtitle')}
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label={t('apiKeys.cancel')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition hover:bg-sunken hover:text-ink disabled:opacity-40"
          >
            ×
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <p
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[12px] text-red-600 dark:border-red-500/25 dark:bg-red-500/10 dark:text-red-400"
            >
              {error}
            </p>
          )}

          <div className="divide-y divide-line-soft rounded-xl border border-line bg-canvas/60">
            {BUILTIN_EXCHANGE_CURRENCIES.map((code) => {
              const defaultRate = DEFAULT_EXCHANGE_RATES[code]
              const value = builtinInputs[code] ?? ''
              const canReset = value.trim() !== ''
              return (
                <div
                  key={code}
                  className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-ink">
                      {code} / USD
                    </div>
                    <p className="mt-0.5 text-xs text-ink-faint">
                      {t('apiKeys.exchangeRateDefaultHint', {
                        currency: code,
                        rate: String(defaultRate),
                      })}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-xs text-ink-faint">1 USD =</span>
                    <input
                      aria-label={`${code} / USD`}
                      type="text"
                      inputMode="decimal"
                      placeholder={String(defaultRate)}
                      disabled={saving}
                      className={`w-24 text-right font-mono ${formFieldClass}`}
                      value={value}
                      onChange={(event) => {
                        const next = event.target.value
                        setBuiltinInputs((prev) => ({ ...prev, [code]: next }))
                        setError('')
                      }}
                    />
                    <span className="w-9 text-xs font-medium text-ink-soft">
                      {code}
                    </span>
                    {canReset && (
                      <button
                        type="button"
                        disabled={saving}
                        aria-label={`${t('apiKeys.resetRate')} ${code}`}
                        onClick={() => {
                          setBuiltinInputs((prev) => ({ ...prev, [code]: '' }))
                          setError('')
                        }}
                        className={`inline-flex h-8 items-center px-2.5 text-xs font-medium ${secondaryButtonClass}`}
                      >
                        {t('apiKeys.resetRate')}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}

            {customRows.map((row) => {
              const inUse = inUseCurrencies?.has(row.code) === true
              return (
                <div
                  key={row.code}
                  className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-ink">
                      {row.code} / USD
                    </div>
                    <p className="mt-0.5 text-xs text-ink-faint">
                      {inUse ?
                        t('apiKeys.currencyInUseHint')
                      : t('apiKeys.customCurrencyHint')}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-xs text-ink-faint">1 USD =</span>
                    <input
                      aria-label={`${row.code} / USD`}
                      type="text"
                      inputMode="decimal"
                      disabled={saving}
                      className={`w-24 text-right font-mono ${formFieldClass}`}
                      value={row.rate}
                      onChange={(event) => {
                        const value = event.target.value
                        setCustomRows((prev) =>
                          prev.map((item) =>
                            item.code === row.code ?
                              { ...item, rate: value }
                            : item,
                          ),
                        )
                        setError('')
                      }}
                    />
                    <span className="w-9 text-xs font-medium text-ink-soft">
                      {row.code}
                    </span>
                    <button
                      type="button"
                      disabled={saving || inUse}
                      aria-label={`${t('apiKeys.remove')} ${row.code}`}
                      onClick={() => {
                        setCustomRows((prev) =>
                          prev.filter((item) => item.code !== row.code),
                        )
                        setError('')
                      }}
                      className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-soft transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:border-rose-500/25 dark:hover:bg-rose-500/10 dark:hover:text-rose-400"
                    >
                      {t('apiKeys.remove')}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="rounded-xl border border-dashed border-line bg-canvas/40 p-3.5">
            <div className="text-xs font-medium text-ink-soft">
              {t('apiKeys.addCustomCurrency')}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <input
                aria-label={t('apiKeys.currencyCode')}
                type="text"
                maxLength={3}
                placeholder="GBP"
                disabled={saving}
                className={`w-24 uppercase font-mono ${formFieldClass}`}
                value={newCode}
                onKeyDown={handleNewCurrencyKeyDown}
                onChange={(event) => {
                  setNewCode(event.target.value.toUpperCase())
                  setError('')
                }}
              />
              <span className="text-xs text-ink-faint">1 USD =</span>
              <input
                aria-label={t('apiKeys.currencyRate')}
                type="text"
                inputMode="decimal"
                placeholder="0.79"
                disabled={saving}
                className={`w-28 text-right font-mono ${formFieldClass}`}
                value={newRate}
                onKeyDown={handleNewCurrencyKeyDown}
                onChange={(event) => {
                  setNewRate(event.target.value)
                  setError('')
                }}
              />
              <button
                type="button"
                disabled={saving}
                onClick={handleAddCurrency}
                className={`inline-flex h-9 items-center px-3 text-xs font-medium ${secondaryButtonClass}`}
              >
                {t('apiKeys.addCurrency')}
              </button>
            </div>
          </div>

          <p className="text-xs leading-5 text-ink-faint">
            {t('apiKeys.exchangeRatesNote')}
          </p>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line-soft px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className={`inline-flex h-9 items-center px-4 text-[13px] font-medium ${secondaryButtonClass}`}
          >
            {t('apiKeys.cancel')}
          </button>
          <button
            type="submit"
            disabled={saving || !isDirty}
            className={`inline-flex h-9 items-center px-4 ${primaryButtonClass}`}
          >
            {t('apiKeys.saveRate')}
          </button>
        </div>
      </form>
    </div>
  )
}
