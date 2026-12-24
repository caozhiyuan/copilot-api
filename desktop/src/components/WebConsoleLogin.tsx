import { useState, type FormEvent } from 'react'
import { useLanguage } from '../contexts/LanguageContext'
import { useTheme } from '../contexts/ThemeContext'
import { primaryButtonClass } from '../lib/button-styles'
import {
  AdminAuthError,
  isRemoteHttpConsole,
  setStoredAdminKey,
  verifyAdminKey,
  type AdminStatusResponse,
} from '../lib/web-api'
import LanguageSelect from './LanguageSelect'
import { CheckboxSwitch } from './ui/FormControls'

export function ConsolePreferences() {
  const { t } = useLanguage()
  const { resolvedTheme, setThemePref } = useTheme()
  return (
    <div className="flex items-center justify-end gap-2 px-4 py-3">
      <button
        type="button"
        onClick={() =>
          setThemePref(resolvedTheme === 'dark' ? 'light' : 'dark')
        }
        className="rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-ink-soft hover:bg-sunken hover:text-ink transition-colors"
      >
        {resolvedTheme === 'dark' ?
          t('settings.themeLight')
        : t('settings.themeDark')}
      </button>
      <LanguageSelect className="pl-2.5 pr-5 py-1 text-xs" />
    </div>
  )
}

interface WebConsoleLoginProps {
  initialError?: string
  adminKeyRotated?: boolean
  onAuthenticated: (status: AdminStatusResponse) => void
}

export default function WebConsoleLogin({
  initialError = '',
  adminKeyRotated = false,
  onAuthenticated,
}: WebConsoleLoginProps) {
  const { t } = useLanguage()
  const [adminKey, setAdminKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [remember, setRemember] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(initialError)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = adminKey.trim()
    if (!trimmed) {
      setError(t('webConsole.keyRequired'))
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const status = await verifyAdminKey(trimmed)
      setStoredAdminKey(trimmed, remember)
      onAuthenticated(status)
    } catch (cause) {
      const message =
        cause instanceof AdminAuthError ? t('webConsole.invalidKey')
        : cause instanceof Error ? cause.message
        : t('webConsole.invalidKey')
      setError(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <ConsolePreferences />

      <div className="flex flex-1 items-center justify-center px-4 pb-12">
        <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-sm">
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-brand text-sm font-extrabold text-white">
              CA
            </div>
            <h1 className="text-lg font-bold text-ink">
              {t('webConsole.title')}
            </h1>
            <p className="mt-1 text-[13px] text-ink-faint">
              {t('webConsole.subtitle')}
            </p>
          </div>

          {isRemoteHttpConsole() && (
            <p
              role="status"
              className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-[13px] text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
            >
              {t('webConsole.insecureOrigin')}
            </p>
          )}
          {adminKeyRotated && (
            <p
              role="status"
              className="mb-4 rounded-lg bg-sunken px-3 py-2 text-[13px] text-ink"
            >
              {t('webConsole.adminKeyRotated')}
            </p>
          )}
          <form
            onSubmit={(event) => void handleSubmit(event)}
            className="space-y-4"
          >
            <div>
              <label
                htmlFor="web-console-admin-key"
                className="mb-1.5 block text-[13px] font-medium text-ink"
              >
                {t('webConsole.adminKeyLabel')}
              </label>
              <div className="relative flex items-center">
                <input
                  id="web-console-admin-key"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={adminKey}
                  onChange={(event) => {
                    setAdminKey(event.target.value)
                    if (error) setError('')
                  }}
                  placeholder={t('webConsole.adminKeyPlaceholder')}
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 pr-16 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((current) => !current)}
                  className="absolute right-2 rounded px-2 py-0.5 text-xs text-ink-soft hover:bg-sunken hover:text-ink"
                >
                  {showKey ? t('webConsole.hideKey') : t('webConsole.showKey')}
                </button>
              </div>
            </div>

            <label className="flex cursor-pointer items-center justify-between">
              <span className="text-[13px] text-ink-soft">
                {t('webConsole.rememberKey')}
              </span>
              <CheckboxSwitch
                checked={remember}
                onChange={setRemember}
                ariaLabel={t('webConsole.rememberKey')}
              />
            </label>

            {error && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-600 dark:border-red-500/30 dark:bg-red-500/15 dark:text-red-400"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className={`${primaryButtonClass} w-full py-2 text-[13px]`}
            >
              {submitting ? t('webConsole.signingIn') : t('webConsole.signIn')}
            </button>
          </form>

          <a
            href="/console/usage"
            className="mt-3 block rounded-lg border border-line py-2 text-center text-[13px] font-medium text-ink-soft hover:bg-sunken"
          >
            {t('webConsole.readOnlyUsage')}
          </a>
          {!adminKeyRotated && (
            <p className="mt-4 text-xs leading-relaxed text-ink-faint">
              {t('webConsole.setupHint')}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
