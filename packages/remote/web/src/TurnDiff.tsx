import { useEffect, useRef, useState } from "react"
import { api, HttpError } from "./api"
import { Icon } from "./Icon"
import { parseDiff, type DiffSummary } from "../../src/turn-diff"

type DiffProps = {
  summary?: DiffSummary
  threadId: string
  messageId: string
  csrf: string
  onUnauthorized: () => void
}

export function TurnDiff(props: DiffProps) {
  const [open, setOpen] = useState(false)
  const { summary } = props
  return (
    <>
      <button
        type="button"
        className="diff-trigger"
        onClick={() => setOpen(true)}
      >
        {summary ?
          <>
            {summary.files} {summary.files === 1 ? "file" : "files"} changed
            <b className="added">+{summary.added}</b>
            <b className="removed">−{summary.removed}</b>
          </>
        : "View changes"}
        <Icon name="chevron-right" />
      </button>
      {open && <DiffDialog {...props} onClose={() => setOpen(false)} />}
    </>
  )
}

function DiffDialog({
  summary,
  threadId,
  messageId,
  csrf,
  onUnauthorized,
  onClose,
}: DiffProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [files, setFiles] = useState<ReturnType<typeof parseDiff>>()
  const [revision, setRevision] = useState(0)
  const [reload, setReload] = useState(0)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api<{ diff: string; revision: number }>(
      "diff",
      { threadId, messageId },
      csrf,
      signal,
    )
      .then(({ diff, revision }) => {
        if (signal.aborted) return
        setFiles(parseDiff(diff))
        setRevision(revision)
        setLoading(false)
      })
      .catch((error: unknown) => {
        if (signal.aborted) return
        setLoading(false)
        setFiles(undefined)
        if (error instanceof HttpError && error.status === 401) onUnauthorized()
        else setFailed(true)
      })
    return () => controller.abort()
  }, [csrf, messageId, onUnauthorized, threadId, reload])

  return (
    <dialog
      ref={dialog}
      className="history-dialog diff-dialog"
      aria-label="Turn changes"
      onCancel={onClose}
    >
      <div className="history-dialog-content">
        <header className="history-header">
          <div className="history-heading">
            <h2>Turn changes</h2>
            {files && (
              <p>
                {files.length} {files.length === 1 ? "file" : "files"} · +
                {files.reduce((n, f) => n + f.added, 0)} −
                {files.reduce((n, f) => n + f.removed, 0)}
              </p>
            )}
          </div>
          {files && summary && summary.revision > revision && (
            <button
              type="button"
              className="diff-refresh"
              disabled={loading}
              onClick={() => {
                setLoading(true)
                setReload((n) => n + 1)
              }}
            >
              {loading ? "Refreshing…" : "New changes · Refresh"}
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Close changes"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="history-scroll">
          {failed ?
            <p role="alert">Changes unavailable. Reopen to try again.</p>
          : !files ?
            <p role="status">Loading changes…</p>
          : files.map((file, index) => (
              <details className="diff-file" key={index} open={index === 0}>
                <summary>
                  <Icon name="chevron-right" />
                  <span>{file.path}</span>
                  <b className="added">+{file.added}</b>
                  <b className="removed">−{file.removed}</b>
                </summary>
                <pre>
                  {file.lines.map(({ text, kind }, i) => (
                    <span key={i} className={kind}>
                      {text}
                      {"\n"}
                    </span>
                  ))}
                </pre>
              </details>
            ))
          }
        </div>
        <footer className="history-footer">
          <Icon name="lock" />
          Read-only · Changes reported by Codex for this turn
        </footer>
      </div>
    </dialog>
  )
}
