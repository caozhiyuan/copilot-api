import { useEffect, useRef, useState } from "react"
import { Icon } from "./Icon"
import type { FileReference, PreviewSource } from "../../src/file-preview"

function TextView({ text, line }: { text: string; line: number }) {
  const selected = useRef<HTMLElement>(null)
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "center" })
  }, [line, text])
  if (!text) return <p>Empty file</p>
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const highlight = line > 0 && line <= lines.length
  return (
    <pre className="file-text">
      <span aria-hidden="true">{lines.map((_, i) => i + 1).join("\n")}</span>
      <code>
        {highlight ?
          <>
            {lines.slice(0, line - 1).join("\n")}
            {line > 1 && "\n"}
            <mark ref={selected}>{lines[line - 1] || " "}</mark>
            {line < lines.length && "\n"}
            {lines.slice(line).join("\n")}
          </>
        : text}
      </code>
    </pre>
  )
}

export type PreviewContext = Omit<PreviewSource, "messageId"> & {
  projectId: string
  csrf: string
  onUnauthorized: () => void
}

export function FilePreview({
  reference,
  threadId,
  messageId,
  history,
  childId,
  projectId,
  csrf,
  onUnauthorized,
  onClose,
}: PreviewContext & {
  messageId: string
  reference: FileReference
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [src, setSrc] = useState("")
  const [text, setText] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [original, setOriginal] = useState(false)
  const { path, line, kind, value } = reference
  const name = path.split(/[\\/]/).at(-1)

  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    const controller = new AbortController()
    const { signal } = controller
    let url: string | undefined
    async function load() {
      const response = await fetch("/api/preview", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({
          projectId,
          path,
          threadId,
          messageId,
          history,
          childId,
        }),
        signal,
      })
      if (signal.aborted) return
      if (response.status === 401) return onUnauthorized()
      if (!response.ok) return setFailed(true)
      if (kind === "text") {
        const content = await response.text()
        if (!signal.aborted) setText(content)
        return
      }
      const blob = await response.blob()
      if (signal.aborted) return
      url = URL.createObjectURL(blob)
      setSrc(url)
    }
    void load().catch(() => {
      if (!signal.aborted) setFailed(true)
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
      node.close()
    }
  }, [
    projectId,
    path,
    kind,
    csrf,
    onUnauthorized,
    threadId,
    messageId,
    history,
    childId,
  ])

  return (
    <dialog
      ref={dialog}
      className="history-dialog file-dialog"
      aria-label="File preview"
      onCancel={(event) => {
        event.stopPropagation()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="history-dialog-content">
        <header className="history-header">
          <div className="history-heading">
            <h2>{name}</h2>
            <p title={value}>{value}</p>
          </div>
          {src && !failed && (
            <button type="button" onClick={() => setOriginal(!original)}>
              {original ? "Fit" : "Actual size"}
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Close preview"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="file-view">
          {failed ?
            <p role="alert">
              Preview unavailable. Check the path, access and file size.
              Expected{" "}
              {kind === "image" ?
                "an image up to 8 MiB"
              : "UTF-8 text up to 512 KiB"}
              .
            </p>
          : text !== undefined ?
            <TextView text={text} line={line} />
          : src ?
            <img
              className={original ? "original" : ""}
              src={src}
              alt={name}
              onError={() => setFailed(true)}
            />
          : <p role="status">Loading preview…</p>}
        </div>
      </div>
    </dialog>
  )
}
