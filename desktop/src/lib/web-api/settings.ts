import { createDefaultSettings } from '../../../shared/default-settings'
import type {
  AppUpdateStatus,
  DesktopSettings,
} from '../../../shared/types/ipc'

const WEB_SETTINGS_STORAGE_KEY = 'copilot-api.console.settings'
const THEME_STORAGE_KEY = 'copilot-api-theme-pref'
const LANG_STORAGE_KEY = 'copilot-api-lang-pref'

export function readWebSettings(): DesktopSettings {
  const defaults = createDefaultSettings()
  try {
    const raw = window.localStorage.getItem(WEB_SETTINGS_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<DesktopSettings>) : {}
    const cachedTheme = window.localStorage.getItem(THEME_STORAGE_KEY)
    const cachedLang = window.localStorage.getItem(LANG_STORAGE_KEY)
    const theme =
      (
        cachedTheme === 'light'
        || cachedTheme === 'dark'
        || cachedTheme === 'auto'
      ) ?
        cachedTheme
      : (
        parsed.theme === 'light'
        || parsed.theme === 'dark'
        || parsed.theme === 'auto'
      ) ?
        parsed.theme
      : defaults.theme
    const language =
      cachedLang === 'en' || cachedLang === 'zh' || cachedLang === 'auto' ?
        cachedLang
      : (
        parsed.language === 'en'
        || parsed.language === 'zh'
        || parsed.language === 'auto'
      ) ?
        parsed.language
      : defaults.language
    return {
      ...defaults,
      theme,
      language,
    }
  } catch {
    return defaults
  }
}

export function writeWebSettings(settings: DesktopSettings): void {
  try {
    window.localStorage.setItem(
      WEB_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        language: settings.language,
        theme: settings.theme,
      }),
    )
    window.localStorage.setItem(THEME_STORAGE_KEY, settings.theme)
    window.localStorage.setItem(LANG_STORAGE_KEY, settings.language)
  } catch {
    // Ignore storage failures.
  }
}

export function unsupportedInWeb(feature: string): Promise<never> {
  return Promise.reject(
    new Error(`${feature} is only available in the desktop app.`),
  )
}

export function disabledUpdateStatus(): AppUpdateStatus {
  return {
    phase: 'disabled',
    currentVersion: '',
    manualInstall: true,
    releaseUrl: 'https://github.com/caozhiyuan/copilot-api/releases',
  }
}
