import { useRef, useState, type FormEvent } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'
import { primaryButtonClass } from '../../lib/button-styles'
import { isRemoteHttpConsole } from '../../lib/web-api'
import { rotateAdminKey } from '../../lib/web-api/admin-key-rotation'
import { inputClass } from './SettingsPrimitives'

export default function WebSecuritySettings({
  onClose,
}: {
  onClose: () => void
}) {
  const { t } = useLanguage()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  const currentKey = useRef<HTMLInputElement>(null)
  const newKey = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLInputElement>(null)
  const insecure = isRemoteHttpConsole()

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting.current || insecure) return
    const current = currentKey.current?.value.trim()
    const next = newKey.current?.value
    if (!current || !next) {
      setError(t('webConsole.rotationRequired'))
      return
    }
    if (confirmation.current?.value !== next) {
      setError(t('webConsole.rotationMismatch'))
      return
    }

    submitting.current = true
    setSaving(true)
    setError('')
    try {
      const outcome = await rotateAdminKey(current, next)
      switch (outcome) {
        case 'rotated':
        case 'expired':
          // Either outcome returns the user to the login screen.
          break
        case 'incorrectCurrentKey':
          setError(t('webConsole.rotationIncorrectCurrent'))
          break
        case 'invalidNewKey':
          setError(t('webConsole.rotationKeyHint'))
          break
        case 'unchangedKey':
        case 'matchesClientKey':
          setError(t('webConsole.rotationKeyNotUnique'))
          break
        case 'conflict':
          setError(t('webConsole.rotationConflict'))
          break
        case 'unconfirmed':
          setError(t('webConsole.rotationUnconfirmed'))
          break
        case 'insecure':
          setError(t('webConsole.rotationSecureRequired'))
          break
        case 'failed':
          setError(t('webConsole.rotationFailed'))
          break
      }
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 dark:bg-black/70">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-security-title"
        className="max-h-full w-full max-w-md overflow-y-auto rounded-xl border border-line bg-surface p-5 shadow-xl"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !submitting.current) onClose()
        }}
      >
        <h2 id="web-security-title" className="font-semibold text-ink">
          {t('settings.title')} / {t('settings.sectionSecurity')}
        </h2>
        <p className="mt-2 text-sm text-ink-soft">
          {t('webConsole.rotationDescription')}
        </p>
        {insecure ?
          <p role="alert" className="mt-4 text-sm text-ink">
            {t('webConsole.rotationSecureRequired')}
          </p>
        : <form
            onSubmit={(event) => void submit(event)}
            className="mt-4 space-y-4"
          >
            <label className="block text-sm text-ink">
              {t('webConsole.rotationCurrentKey')}
              <input
                ref={currentKey}
                type="password"
                autoComplete="current-password"
                required
                autoFocus
                disabled={saving}
                className={`${inputClass} mt-1`}
              />
            </label>
            <label className="block text-sm text-ink">
              {t('webConsole.rotationNewKey')}
              <input
                ref={newKey}
                type="password"
                autoComplete="new-password"
                required
                minLength={32}
                maxLength={256}
                aria-describedby="web-rotation-key-hint"
                disabled={saving}
                className={`${inputClass} mt-1`}
              />
            </label>
            <p id="web-rotation-key-hint" className="text-xs text-ink-soft">
              {t('webConsole.rotationKeyHint')}
            </p>
            <label className="block text-sm text-ink">
              {t('webConsole.rotationConfirmKey')}
              <input
                ref={confirmation}
                type="password"
                autoComplete="new-password"
                required
                maxLength={256}
                disabled={saving}
                className={`${inputClass} mt-1`}
              />
            </label>
            {error && (
              <p
                role="alert"
                className="text-sm text-red-600 dark:text-red-400"
              >
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="rounded-md border border-line px-3 py-1.5 text-sm text-ink-soft hover:bg-sunken"
              >
                {t('settings.cancel')}
              </button>
              <button
                type="submit"
                disabled={saving}
                className={`${primaryButtonClass} min-w-28 whitespace-nowrap px-4 py-2 text-sm`}
              >
                {saving ? t('settings.saving') : t('webConsole.rotationAction')}
              </button>
            </div>
          </form>
        }
        {insecure && (
          <button
            type="button"
            onClick={onClose}
            className="mt-4 rounded-md border border-line px-3 py-1.5 text-sm text-ink-soft hover:bg-sunken"
          >
            {t('settings.cancel')}
          </button>
        )}
      </div>
    </div>
  )
}
