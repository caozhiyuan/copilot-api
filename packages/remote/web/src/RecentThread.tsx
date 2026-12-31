import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from "react"
import type { Snapshot } from "../../src/server/codex"
import { Icon } from "./Icon"

type Recent = Snapshot["threads"][number]

export function threadActionsBlocked(thread: Recent) {
  return !!(
    thread.removalBlocked
    || thread.busy
    || thread.approvalCount
    || thread.goalActive
  )
}

const holdDelay = 500
const moveTolerance = 10

export function RecentThread({
  thread,
  projectName,
  selected,
  canNavigate,
  hasDraft,
  onNavigate,
  onPin,
  onRemove,
  onArchive,
}: {
  thread: Recent
  projectName?: string
  selected: boolean
  canNavigate: boolean
  hasDraft: boolean
  onNavigate: () => void
  onPin: (pinned: boolean, trigger: HTMLButtonElement) => void
  onRemove: (trigger: HTMLButtonElement) => void
  onArchive: (trigger: HTMLButtonElement) => void
}) {
  const title = thread.title || "New conversation"
  const blocked = !canNavigate
  const archiveBlocked = threadActionsBlocked(thread)
  const removeBlocked = archiveBlocked || (selected && hasDraft)
  const trigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const firstAction = useRef<HTMLButtonElement>(null)
  const hold = useRef<{
    id: number
    x: number
    y: number
    timer: ReturnType<typeof setTimeout>
  } | null>(null)
  const suppressTap = useRef(false)
  const ignoreRelease = useRef(false)
  const [open, setOpen] = useState<"menu" | "sheet" | null>(null)

  function cancelHold() {
    if (hold.current) clearTimeout(hold.current.timer)
    hold.current = null
  }

  function dismiss(restore = true) {
    setOpen(null)
    if (restore) requestAnimationFrame(() => trigger.current?.focus())
  }

  function openActions(sheet: boolean, fromHold = false) {
    if (blocked) return
    ignoreRelease.current = fromHold
    setOpen(sheet || window.innerWidth <= 700 ? "sheet" : "menu")
  }

  useEffect(() => cancelHold, [])
  useEffect(() => {
    if (blocked) {
      cancelHold()
      setOpen(null)
    }
  }, [blocked])

  useEffect(() => {
    const node = dialog.current
    const anchor = trigger.current
    if (!open || !node || !anchor || blocked) return
    node.showModal()
    const bounds = anchor.getBoundingClientRect()
    const size = node.getBoundingClientRect()
    node.style.setProperty(
      "--recent-left",
      Math.max(
        8,
        Math.min(bounds.right - size.width, window.innerWidth - size.width - 8),
      ) + "px",
    )
    node.style.setProperty(
      "--recent-top",
      Math.max(
        8,
        bounds.bottom + size.height + 6 <= window.innerHeight - 8 ?
          bounds.bottom + 6
        : bounds.top - size.height - 6,
      ) + "px",
    )
    firstAction.current?.focus()
    function resize() {
      setOpen(null)
    }
    window.addEventListener("resize", resize)
    return () => {
      window.removeEventListener("resize", resize)
      if (node.open) node.close()
    }
  }, [open, blocked])

  function pointerDown(event: PointerEvent<HTMLButtonElement>) {
    cancelHold()
    if (!event.isPrimary) {
      suppressTap.current = true
      return
    }
    suppressTap.current = false
    if (
      blocked
      || (event.pointerType !== "touch" && event.pointerType !== "pen")
      || event.button !== 0
    )
      return
    hold.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        hold.current = null
        suppressTap.current = true
        openActions(true, true)
      }, holdDelay),
    }
  }

  function pointerMove(event: PointerEvent<HTMLButtonElement>) {
    const pending = hold.current
    if (
      pending?.id === event.pointerId
      && Math.hypot(event.clientX - pending.x, event.clientY - pending.y)
        > moveTolerance
    ) {
      suppressTap.current = true
      cancelHold()
    }
  }

  function pointerEnd(event: PointerEvent<HTMLButtonElement>) {
    if (hold.current?.id === event.pointerId) {
      if (event.type === "pointercancel") suppressTap.current = true
      cancelHold()
    }
  }

  function choose(event: MouseEvent, action: "pin" | "remove" | "archive") {
    if (
      blocked
      || (action === "remove" && removeBlocked)
      || (action === "archive" && archiveBlocked)
      || (ignoreRelease.current && event.detail !== 0)
      || !trigger.current
    )
      return
    const anchor = trigger.current
    dismiss(false)
    if (action === "pin") onPin(!thread.pinned, anchor)
    else if (action === "remove") onRemove(anchor)
    else onArchive(anchor)
  }

  return (
    <div className="thread-row">
      <button
        type="button"
        className={
          "thread"
          + (selected ? " selected" : "")
          + (!blocked ? " holdable" : "")
        }
        aria-current={selected ? "true" : undefined}
        disabled={!canNavigate}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerEnd}
        onPointerCancel={pointerEnd}
        onContextMenu={(event) => {
          // Only suppress the native touch callout on a row that supports long press.
          const type = (event.nativeEvent as globalThis.PointerEvent)
            .pointerType
          if (
            !blocked
            && (hold.current
              || suppressTap.current
              || type === "touch"
              || type === "pen")
          )
            event.preventDefault()
        }}
        onClick={(event) => {
          cancelHold()
          if (suppressTap.current && event.detail !== 0) {
            suppressTap.current = false
            event.preventDefault()
            return
          }
          onNavigate()
        }}
      >
        <Icon name="chat" />
        <span className="thread-name">
          <span className="thread-title">
            <strong>{title}</strong>
            {thread.pinned && (
              <span className="thread-pin" title="Pinned conversation">
                <Icon name="pin" />
                <span className="sr-only">Pinned</span>
              </span>
            )}
          </span>
          <small className="thread-meta">
            <span>{projectName}</span>
            {thread.approvalCount ?
              <span className="thread-approval">
                {thread.approvalCount} approval
                {thread.approvalCount > 1 ? "s" : ""}
              </span>
            : thread.busy ?
              <span className="thread-running">Running</span>
            : thread.goalActive && (
                <span className="thread-running">Goal active</span>
              )
            }
          </small>
        </span>
      </button>
      <button
        type="button"
        ref={trigger}
        className="thread-more"
        aria-label={"Conversation actions for " + title}
        aria-haspopup="dialog"
        aria-expanded={!!open && !blocked}
        disabled={blocked}
        onClick={(event) =>
          openActions(
            (event.nativeEvent as globalThis.PointerEvent).pointerType
              === "touch",
          )
        }
      >
        <Icon name="more" />
      </button>
      {!!open && !blocked && (
        <dialog
          ref={dialog}
          className={"recent-actions" + (open === "sheet" ? " sheet" : "")}
          aria-label={"Conversation actions for " + title}
          onPointerDown={() => {
            ignoreRelease.current = false
          }}
          onCancel={(event) => {
            event.preventDefault()
            dismiss()
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !ignoreRelease.current)
              dismiss()
          }}
        >
          <div className="recent-actions-content">
            <h2>{title}</h2>
            <button
              type="button"
              className="recent-pin"
              ref={firstAction}
              onClick={(event) => choose(event, "pin")}
            >
              <Icon name={thread.pinned ? "unpin" : "pin"} />
              <span>
                <strong>
                  {thread.pinned ? "Unpin conversation" : "Pin conversation"}
                </strong>
                <small>
                  {thread.pinned ?
                    "Return to recent order"
                  : "Keep at top of recents"}
                </small>
              </span>
            </button>
            <div className="recent-actions-divider" />
            <button
              type="button"
              className="recent-remove"
              disabled={removeBlocked}
              onClick={(event) => choose(event, "remove")}
            >
              <Icon name="remove-recent" />
              <span>
                <strong>Remove from recents</strong>
                <small>
                  {archiveBlocked ?
                    "Wait for the conversation to finish"
                  : removeBlocked ?
                    "Send or clear your draft first"
                  : "Keep in Codex history"}
                </small>
              </span>
            </button>
            <div className="recent-actions-divider" />
            <button
              type="button"
              className="recent-archive"
              disabled={archiveBlocked}
              onClick={(event) => choose(event, "archive")}
            >
              <Icon name="archive" />
              <span>
                <strong>Archive conversation</strong>
                <small>Archive in Codex</small>
              </span>
            </button>
            <button
              type="button"
              className="recent-cancel"
              onClick={(event) => {
                if (!ignoreRelease.current || event.detail === 0) dismiss()
              }}
            >
              Cancel
            </button>
          </div>
        </dialog>
      )}
    </div>
  )
}
