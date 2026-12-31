import { useEffect, useId, useRef, useState } from "react"
import { Icon } from "./Icon"

export function ArchiveDialog({
  title,
  discardsDraft,
  disabled,
  onConfirm,
  onClose,
}: {
  title: string
  discardsDraft: boolean
  disabled: boolean
  onConfirm: (onError: (message: string) => void) => Promise<boolean>
  onClose: (archived: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const pendingRef = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    cancelButton.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  function dismiss() {
    if (!pendingRef.current) onClose(false)
  }

  async function archive() {
    if (pendingRef.current || disabled) return
    pendingRef.current = true
    setPending(true)
    setError("")
    const ok = await onConfirm(setError)
    pendingRef.current = false
    setPending(false)
    if (ok) onClose(true)
    else requestAnimationFrame(() => cancelButton.current?.focus())
  }

  return (
    <dialog
      className="archive-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss()
      }}
    >
      <div className="archive-dialog-content">
        <div className="archive-dialog-icon">
          <Icon name="archive" />
        </div>
        <h2 id={titleId}>Archive conversation?</h2>
        <p className="archive-item-title" title={title}>
          {title}
        </p>
        <p id={descriptionId}>
          Archive this conversation in Codex and remove it from Recents. Its
          history will not be deleted.
        </p>
        {discardsDraft && (
          <p className="archive-draft-warning">
            Your unsent draft will be discarded.
          </p>
        )}
        {error && (
          <p role="alert" className="archive-dialog-error">
            {error}
          </p>
        )}
        <div className="archive-dialog-actions">
          <button
            type="button"
            className="dialog-cancel"
            ref={cancelButton}
            disabled={pending}
            onClick={dismiss}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={disabled || pending}
            onClick={() => void archive()}
          >
            {pending ? "Archiving…" : "Archive"}
          </button>
        </div>
      </div>
    </dialog>
  )
}
