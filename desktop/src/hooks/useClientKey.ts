import { useEffect, useState } from 'react'
import { useLanguage } from '../contexts/LanguageContext'
import type {
  ClientKeyOption,
  GatewayApiKeyConfig,
} from '../../shared/types/ipc'

const CUSTOM_KEY_SENTINEL = ':custom'

function isKeyActive(key: GatewayApiKeyConfig): boolean {
  if (key.enabled === false) return false
  if (!key.expiresAt) return true
  return Date.parse(key.expiresAt) > Date.now()
}

export function useClientKey(customApiKey?: string, enabled = true) {
  const { t } = useLanguage()
  const [choice, setChoice] = useState<ClientKeyOption>()
  const [refreshTick, setRefreshTick] = useState(0)
  const [keyResult, setKeyResult] = useState<{
    choice?: ClientKeyOption
    tick: number
    key?: GatewayApiKeyConfig
    error?: boolean
  }>()

  const usingCustomKey = choice?.id === CUSTOM_KEY_SENTINEL
  useEffect(() => {
    if (!enabled || usingCustomKey) return
    let active = true
    const load = async () => {
      try {
        const option =
          choice
          ?? (
            await window.electronAPI.getManagedApiKeyOptions({
              name: '',
              limit: 1,
              activeOnly: true,
            })
          ).items[0]
        if (!active) return
        const key =
          option ?
            await window.electronAPI.getManagedApiKey(option.id)
          : undefined
        if (key && !isKeyActive(key)) throw new Error('Inactive key')
        if (active) setKeyResult({ choice, tick: refreshTick, key })
      } catch {
        if (active) setKeyResult({ choice, tick: refreshTick, error: true })
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [choice, enabled, refreshTick, usingCustomKey])

  const keysLoading =
    enabled
    && !usingCustomKey
    && (keyResult?.tick !== refreshTick || keyResult.choice !== choice)
  const keyError = !usingCustomKey && !keysLoading && keyResult?.error === true
  const loadedKey = keysLoading ? undefined : keyResult?.key
  // Never upload a manually entered secret for discovery.
  const selectedKey =
    (
      usingCustomKey
      && loadedKey
      && (!isKeyActive(loadedKey) || loadedKey.key !== customApiKey?.trim())
    ) ?
      undefined
    : loadedKey
  const customOption = {
    id: CUSTOM_KEY_SENTINEL,
    name: t('clients.web.customKeyOption'),
  }
  const noAuth = { id: '', name: t('clients.noAuth') }
  const noActiveKeys = keyResult && !keyResult.error && !keyResult.key
  const placeholder =
    keysLoading ? t('apiKeys.loading')
    : keyError ? t('apiKeys.loadError')
    : noAuth.name
  const displayedKey =
    usingCustomKey ? customOption : (
      (selectedKey ?? choice ?? { id: '', name: placeholder })
    )

  const shortcuts = noActiveKeys ? [noAuth] : []
  if (customApiKey !== undefined) shortcuts.push(customOption)

  function refreshKeys() {
    if (!choice && selectedKey)
      setChoice({ id: selectedKey.id, name: selectedKey.name })
    setRefreshTick((value) => value + 1)
  }

  return {
    selectedKey,
    usingCustomKey,
    keysLoading,
    keyError,
    refreshTick,
    refreshKeys,
    keySelectProps: {
      label: t('clients.apiKey'),
      value: displayedKey,
      shortcuts,
      activeOnly: true,
      onChange: (item: ClientKeyOption) =>
        setChoice(item.id ? item : undefined),
    },
  }
}
