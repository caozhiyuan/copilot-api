import { useEffect, useRef, useState } from 'react'
import type { TokenUsageSummary } from '../../../shared/types/ipc'
import type { DashboardTranslateFn } from './dashboard-format'
import {
  drawUsageCard,
  usageCardData,
  SHARE_STYLES,
  requestShare,
  type ShareStyle,
} from './usage-share-card'

const buttonBase =
  'rounded-md border border-line bg-surface px-2.5 py-1 text-[13px] hover:bg-sunken'
const button = `${buttonBase} text-ink-soft disabled:opacity-40`

export function UsageShareButton({
  summary,
  t,
}: {
  summary: TokenUsageSummary | null
  t: DashboardTranslateFn
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [card, setCard] = useState<ReturnType<typeof usageCardData> | null>(
    null,
  )
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`${buttonBase} text-ink disabled:cursor-not-allowed`}
        disabled={!summary?.totals.request_count}
        onClick={() => summary && setCard(usageCardData(summary, t))}
      >
        {t('dashboard.share')}
      </button>
      {card && (
        <UsageShareDialog
          card={card}
          t={t}
          onClose={() => {
            setCard(null)
            trigger.current?.focus()
          }}
        />
      )}
    </>
  )
}

function UsageShareDialog({
  card,
  t,
  onClose,
}: {
  card: ReturnType<typeof usageCardData>
  t: DashboardTranslateFn
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [style, setStyle] = useState<ShareStyle>(SHARE_STYLES[0])
  const [exported, setExported] = useState<{
    style: ShareStyle
    blob: Blob
  } | null>(null)
  const png = exported?.style === style ? exported.blob : null
  const [message, setMessage] = useState('')
  useEffect(() => {
    const el = dialog.current
    el?.showModal()
    return () => el?.close()
  }, [])
  useEffect(() => {
    let active = true
    setExported(null)
    setMessage('')
    const failed = () => setMessage(t('dashboard.shareFailed'))
    try {
      const image = canvas.current
      if (image) {
        drawUsageCard(image, card, style)
        image.toBlob((blob) => {
          if (!active) return
          if (blob) setExported({ style, blob })
          else failed()
        }, 'image/png')
      }
    } catch {
      failed()
    }
    return () => {
      active = false
    }
  }, [card, style, t])

  function close() {
    dialog.current?.close()
    onClose()
  }
  async function copy() {
    if (!png) return
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      setMessage(t('dashboard.shareCopied'))
    } catch {
      setMessage(t('dashboard.shareCopyFailed'))
    }
  }
  function download() {
    if (!png) return
    const url = URL.createObjectURL(png)
    const link = document.createElement('a')
    link.href = url
    link.download = `copilot-api-usage-${style}.png`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <dialog
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      aria-label={t('dashboard.shareImage')}
      className="m-auto max-h-[92dvh] w-[min(94vw,800px)] flex-col overflow-auto rounded-xl border border-line bg-surface p-4 text-ink shadow-xl open:flex backdrop:bg-black/45"
    >
      <header className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{t('dashboard.shareImage')}</h2>
        <button type="button" className={button} onClick={close}>
          {t('configEditor.close')}
        </button>
      </header>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-ink-soft text-xs">
          {t('dashboard.shareStyle')}
        </span>
        {SHARE_STYLES.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={style === value}
            className={`${button} ${style === value ? 'font-semibold ring-1 ring-accent' : ''}`}
            onClick={() => setStyle(value)}
          >
            {t(`dashboard.shareStyle${value}`)}
          </button>
        ))}
      </div>
      <canvas
        ref={canvas}
        role="img"
        aria-label={[
          card.title,
          card.period,
          ...card.hero,
          ...card.requests,
          ...card.metrics.flat(),
          card.costLabel,
          ...card.costs,
          card.modelLabel,
          ...card.models.map(
            ([name, count]) =>
              `${name}: ${count}, ${(requestShare(count, card.requests[1]) * 100).toFixed(1)}%`,
          ),
        ].join(', ')}
        className="block h-auto min-h-0 w-full rounded-lg object-contain"
      />
      <footer className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <span role="status" className="mr-auto text-xs text-ink-soft">
          {message}
        </span>
        <button
          type="button"
          disabled={!png}
          className={button}
          onClick={() => void copy()}
        >
          {t('dashboard.shareCopy')}
        </button>
        <button
          type="button"
          disabled={!png}
          className={button}
          onClick={download}
        >
          {t('dashboard.shareDownload')}
        </button>
      </footer>
    </dialog>
  )
}
