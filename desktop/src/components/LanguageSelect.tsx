import { useLanguage } from '../contexts/LanguageContext'
import type { LangPreference } from '../locales'

const languageSelectBaseClass =
  'max-w-24 truncate cursor-pointer rounded-md border border-line bg-surface text-ink-soft transition-colors hover:bg-sunken hover:text-ink focus:outline-none focus:ring-2 focus:ring-brand/25'

export default function LanguageSelect({
  className = '',
}: {
  className?: string
}) {
  const { langPref, setLangPref, t } = useLanguage()

  const langOptions: { value: LangPreference; label: string }[] = [
    { value: 'auto', label: t('settings.langAutoShort') },
    { value: 'en', label: t('settings.langEn') },
    { value: 'zh', label: t('settings.langZh') },
  ]

  return (
    <select
      aria-label={t('settings.sectionLanguage')}
      value={langPref}
      onChange={(event) => setLangPref(event.target.value as LangPreference)}
      className={`${languageSelectBaseClass} ${className}`}
    >
      {langOptions.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  )
}
