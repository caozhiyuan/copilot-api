import { useEffect, useRef, useState } from 'react'
import type { ClientKeyOption } from '../../shared/types/ipc'
import { useLanguage } from '../contexts/LanguageContext'
import {
  compactSelectClass,
  formFieldClass,
  formSelectClass,
  SelectChevron,
} from './ui/FormControls'

interface ClientKeySelectProps {
  label: string
  value: ClientKeyOption
  shortcuts: ClientKeyOption[]
  activeOnly: boolean
  onChange: (key: ClientKeyOption) => void
}

export default function ClientKeySelect(props: ClientKeySelectProps) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const { label, value, activeOnly, shortcuts } = props
  const close = () => {
    setOpen(false)
    trigger.current?.focus()
  }
  return (
    <div
      className={activeOnly ? 'relative mt-1.5' : 'relative w-44 max-w-full'}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.stopPropagation()
          close()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-expanded={open}
        className={`relative flex items-center justify-between gap-2 ${activeOnly ? formSelectClass : compactSelectClass}`}
        onClick={() => setOpen(!open)}
      >
        <span className="truncate">
          {shortcuts.find((option) => option.id === value.id)?.name
            || value.name
            || value.id}
        </span>
        {activeOnly ?
          <span aria-hidden="true">▾</span>
        : <SelectChevron />}
      </button>
      {open && (
        <KeyMenu
          {...props}
          onChange={(key) => {
            close()
            props.onChange(key)
          }}
        />
      )}
    </div>
  )
}

function KeyMenu({
  value,
  shortcuts,
  activeOnly,
  onChange,
}: ClientKeySelectProps) {
  const { t } = useLanguage()
  const search = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [after, setAfter] = useState<string>()
  const [items, setItems] = useState<ClientKeyOption[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const page = await window.electronAPI.getManagedApiKeyOptions({
          name,
          after,
          activeOnly,
          limit: 20,
        })
        if (!active) return
        setItems((previous) =>
          after ? [...previous, ...page.items] : page.items,
        )
        setHasMore(page.hasMore)
        setStatus('ready')
      } catch {
        if (active) setStatus('error')
      }
    }
    const timer =
      name && !after ? setTimeout(() => void load(), 300) : undefined
    if (!timer) void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [activeOnly, name, after])

  return (
    <div className="absolute right-0 top-full z-30 mt-1 w-full rounded-lg border border-line bg-surface p-2 text-[13px] text-ink shadow-lg">
      <input
        ref={search}
        autoFocus
        type="search"
        aria-label={t('apiKeys.searchName')}
        placeholder={t('apiKeys.searchName')}
        className={formFieldClass}
        maxLength={512}
        value={name}
        onChange={(event) => {
          setName(event.target.value)
          setAfter(undefined)
          setItems([])
          setStatus('loading')
        }}
      />
      <div
        className="mt-1 max-h-60 overflow-y-auto"
        onMouseDown={(event) => event.preventDefault()}
      >
        {[...shortcuts, ...items].map((item) => (
          <button
            type="button"
            key={item.id}
            title={item.name || item.id}
            aria-pressed={item.id === value.id}
            className="block w-full truncate rounded-md px-2 py-1.5 text-left hover:bg-sunken aria-pressed:bg-sunken aria-pressed:font-medium"
            onClick={() => onChange(item)}
          >
            {item.name || item.id}
          </button>
        ))}
        {status !== 'ready' || !items.length ?
          <p role="status" className="px-2 py-2 text-xs text-ink-soft">
            {status === 'loading' ?
              t('apiKeys.loading')
            : status === 'error' ?
              t('apiKeys.loadError')
            : t('apiKeys.emptySearch')}
          </p>
        : hasMore && (
            <button
              type="button"
              className="w-full rounded-md py-2 text-xs font-medium text-ink-soft hover:bg-sunken"
              onClick={() => {
                search.current?.focus({ preventScroll: true })
                setStatus('loading')
                setAfter(items.at(-1)?.id)
              }}
            >
              {t('apiKeys.loadMore')}
            </button>
          )
        }
      </div>
    </div>
  )
}
