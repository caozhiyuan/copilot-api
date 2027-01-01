import { useEffect, useRef, useState } from "react"
import { api, HttpError } from "./api"
import { Icon } from "./Icon"

type DiffFile = {
  path: string
  added: number
  removed: number
  lines: { text: string; kind: string }[]
}

export function parseDiff(diff: string) {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let inHunk = false
  // Show invisible direction overrides literally, even in file names.
  const lines = diff
    .replace(
      /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16),
    )
    .split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  for (const line of lines) {
    const git = line.startsWith("diff --git ")
    if (!file || git) {
      file = {
        path: git ? line.slice(11).split(" b/").at(-1)! : "Patch",
        added: 0,
        removed: 0,
        lines: [],
      }
      files.push(file)
      inHunk = false
    }
    let kind = ""
    if (line.startsWith("@@ ")) {
      inHunk = true
      kind = "hunk"
    } else if (!inHunk) {
      // Omit redundant Git headers and long blob IDs on narrow screens.
      if (git || line.startsWith("index ")) continue
      if (
        (line.startsWith("--- ") || line.startsWith("+++ "))
        && line.slice(4) !== "/dev/null"
      )
        file.path = line.slice(4).replace(/^[ab]\//, "")
      if (line.startsWith("rename to ")) file.path = line.slice(10)
    } else if (line.startsWith("+")) {
      file.added++
      kind = "added"
    } else if (line.startsWith("-")) {
      file.removed++
      kind = "removed"
    }
    file.lines.push({ text: line, kind })
  }
  return files
}

type DiffProps = {
  threadId: string
  messageId: string
  csrf: string
  onUnauthorized: () => void
}

export function TurnDiff(props: DiffProps) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="diff-trigger"
        onClick={() => setOpen(true)}
      >
        View changes <Icon name="chevron-right" />
      </button>
      {open && <DiffDialog {...props} onClose={() => setOpen(false)} />}
    </>
  )
}

function DiffDialog({
  threadId,
  messageId,
  csrf,
  onUnauthorized,
  onClose,
}: DiffProps & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [files, setFiles] = useState<DiffFile[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    const controller = new AbortController()
    const { signal } = controller
    void api<{ diff: string }>("diff", { threadId, messageId }, csrf, signal)
      .then(({ diff }) => {
        if (!signal.aborted) setFiles(parseDiff(diff))
      })
      .catch((error: unknown) => {
        if (signal.aborted) return
        if (error instanceof HttpError && error.status === 401) onUnauthorized()
        else setFailed(true)
      })
    return () => {
      controller.abort()
      node.close()
    }
  }, [csrf, messageId, onUnauthorized, threadId])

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
