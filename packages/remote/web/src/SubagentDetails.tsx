import { useEffect, useId, useRef, useState } from "react"
import type {
  Subagent,
  SubagentDetail,
  SubagentLiveUpdate,
  SubagentLiveItem,
  SubagentStatus,
} from "../../src/server/codex"
import {
  applySubagentPatch,
  type SubagentPatch,
} from "../../src/subagent-patch"
import { mergeToolMetrics, replayedItems } from "../../src/subagent-history"
import { HttpError, api } from "./api"
import {
  type VisibleTurnActivity,
  turnActivity,
  ActivityIndicator,
  ThoughtMarker,
  MessageText,
} from "./Message"
import { agentStatusLabels } from "./SubagentPanel"
import { Icon } from "./Icon"

const detailUnavailableText: Record<
  NonNullable<SubagentDetail["reason"]>,
  string
> = {
  history_unavailable: "Codex has no readable history for this subagent yet.",
  metadata_unavailable: "Codex could not verify this subagent's metadata.",
  read_timeout: "Codex did not respond in time. Try again.",
  history_too_large: "The recent history exceeds the read-only display limit.",
}

export function SubagentDetails({
  projectId,
  parentThreadId,
  agent,
  parentBusy,
  csrf,
  onClose,
  onUnauthorized,
}: {
  projectId: string
  parentThreadId: string
  agent: Subagent
  parentBusy: boolean
  csrf: string
  onClose: () => void
  onUnauthorized: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const [detail, setDetail] = useState<SubagentDetail | null>(null)
  const [overlay, setOverlay] = useState<SubagentLiveItem[]>([])
  const [nativeLive, setNativeLive] = useState(false)
  const [childActivity, setChildActivity] =
    useState<VisibleTurnActivity | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [fetching, setFetching] = useState(true)
  const monitor = useRef({ status: agent.status, parentBusy })
  const runtime = useRef<{
    retry: () => void
    statusChanged: (previous: {
      status: SubagentStatus
      parentBusy: boolean
    }) => void
  } | null>(null)
  const titleId = useId()
  const childId = agent.id

  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    backButton.current?.focus()
    return () => {
      if (node?.open) node.close()
    }
  }, [])

  useEffect(() => {
    const previous = monitor.current
    monitor.current = { status: agent.status, parentBusy }
    runtime.current?.statusChanged(previous)
  }, [agent.status, parentBusy])

  useEffect(() => {
    let disposed = false
    let source: EventSource | null = null
    let awaitingInitial = false
    let connectedLive = false
    let initialReceived = false
    let initialTimer: ReturnType<typeof setTimeout> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight: AbortController | null = null
    let forcedRead = false
    let seenRevision = -1
    let seenSettled = 0
    let liveItems: SubagentLiveItem[] = []
    const covered = new Map<string, number>()

    const active = () => {
      const { status, parentBusy } = monitor.current
      return (
        parentBusy
        || status === "running"
        || status === "pendingInit"
        || status === "unknown"
      )
    }
    const visible = () => !disposed && !document.hidden
    const stopTimer = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    }
    const closeStream = () => {
      if (initialTimer !== undefined) clearTimeout(initialTimer)
      initialTimer = undefined
      source?.close()
      source = null
      awaitingInitial = false
      connectedLive = false
      setNativeLive(false)
      setChildActivity(null)
    }
    const invalidate = () => {
      disposed = true
      stopTimer()
      closeStream()
      inFlight?.abort()
      setDetail(null)
      setOverlay([])
      onClose()
    }
    const resetOverlay = () => {
      seenRevision = -1
      seenSettled = 0
      covered.clear()
      liveItems = []
      setOverlay([])
      setChildActivity(null)
    }
    const publishOverlay = () => {
      setOverlay(
        liveItems.filter(
          (item) => item.revision > (covered.get(item.id) ?? -1),
        ),
      )
    }
    const validDetail = (result: SubagentDetail) =>
      result?.parentThreadId === parentThreadId && result.agent?.id === childId

    function queueRead(delay = 4000, force = false) {
      if (force) forcedRead = true
      if (!visible() || awaitingInitial || inFlight) return
      if (!forcedRead && (connectedLive || !active())) return
      stopTimer()
      timer = setTimeout(() => {
        timer = undefined
        void read()
      }, delay)
    }

    async function read() {
      if (!visible() || awaitingInitial || inFlight) return
      if (!forcedRead && (connectedLive || !active())) return
      const controller = new AbortController()
      inFlight = controller
      const mustRead = forcedRead
      const watermark = seenRevision
      forcedRead = false
      let delayed = false
      setFetching(true)
      try {
        const result = await api<SubagentDetail>(
          "subagents/read",
          { parentThreadId, childId },
          csrf,
          controller.signal,
        )
        if (!visible() || controller.signal.aborted) return
        if (!validDetail(result)) {
          invalidate()
          return
        }
        initialReceived = true
        setDetail(result)
        setError("")
        if (!result.available) {
          closeStream()
          resetOverlay()
          delayed = true
        } else {
          for (const item of replayedItems(result, liveItems, watermark))
            covered.set(item.id, item.revision)
          while (covered.size > 256) {
            const oldest = covered.keys().next().value
            if (oldest === undefined) break
            covered.delete(oldest)
          }
          publishOverlay()
        }
      } catch (reason: unknown) {
        if (!visible() || controller.signal.aborted) return
        if (reason instanceof HttpError && reason.status === 401) {
          disposed = true
          stopTimer()
          closeStream()
          setDetail(null)
          setOverlay([])
          onUnauthorized()
        } else if (
          reason instanceof HttpError
          && reason.status === 409
          && reason.code === "busy"
        ) {
          // Aborting a browser read cannot cancel an already-started native
          // read. Busy is temporary, never proof of revoked authorization.
          forcedRead ||= mustRead || active()
          delayed = true
          setError("History read is busy. Retrying shortly.")
        } else if (
          reason instanceof HttpError
          && [403, 404, 409].includes(reason.status)
        ) {
          invalidate()
        } else {
          setError("Unable to refresh subagent details. Try again.")
          delayed = true
        }
      } finally {
        if (inFlight === controller) {
          inFlight = null
          if (visible() && !controller.signal.aborted) {
            setLoading(false)
            setFetching(false)
            if (forcedRead) queueRead(delayed ? 4000 : 0)
            else if (!source && active() && !delayed) connect()
            else queueRead(4000)
          }
        }
      }
    }

    function connect() {
      if (!visible() || source || inFlight) return
      stopTimer()
      resetOverlay()
      const address =
        "/api/subagents/events?"
        + new URLSearchParams({
          parentThreadId,
          childId,
          patch: "1",
        }).toString()
      let base: SubagentLiveUpdate | undefined
      const stream = new EventSource(address)
      source = stream
      awaitingInitial = true
      connectedLive = false
      setFetching(true)
      const current = () => visible() && source === stream
      const fallback = () => {
        if (!current()) return
        closeStream()
        // EventSource hides HTTP status; a bounded POST can distinguish a
        // transient busy read from revoked authentication or project scope.
        queueRead(initialReceived ? 4000 : 0, true)
      }
      initialTimer = setTimeout(fallback, 7000)
      stream.addEventListener("detail", (event: MessageEvent<string>) => {
        if (!current()) return
        try {
          const result = JSON.parse(event.data) as SubagentDetail
          if (!validDetail(result)) {
            invalidate()
            return
          }
          if (initialTimer !== undefined) clearTimeout(initialTimer)
          initialTimer = undefined
          awaitingInitial = false
          initialReceived = true
          base = undefined
          resetOverlay()
          setDetail(result)
          setError("")
          setLoading(false)
          setFetching(false)
          if (!result.available) {
            closeStream()
            queueRead(4000)
          } else if (forcedRead) queueRead(0)
          else queueRead(4000)
        } catch {
          fallback()
        }
      })
      const receiveActivity = (event: MessageEvent<string>) => {
        if (!current()) return
        try {
          const frame = JSON.parse(event.data) as
            SubagentLiveUpdate | SubagentPatch
          if (
            frame.parentThreadId !== parentThreadId
            || frame.childId !== childId
          ) {
            invalidate()
            return
          }
          const update =
            event.type === "patch" ?
              applySubagentPatch(base, frame as SubagentPatch)
            : (frame as SubagentLiveUpdate)
          if (!update) return fallback()
          if (update.revision <= seenRevision) return
          base = update
          seenRevision = update.revision
          liveItems = update.items
          // Only the verified live child feed may report a transient phase.
          // A settled or absent phase clears the indicator.
          setChildActivity(turnActivity(update.activity))
          publishOverlay()
          // The revision-zero initial snapshot is only a baseline; a nonzero
          // revision is evidence of an observed native event, not a timer.
          if (update.revision > 0) {
            connectedLive = true
            setNativeLive(true)
            if (!forcedRead) stopTimer()
          }
          if (update.settled > seenSettled) {
            seenSettled = update.settled
            queueRead(0, true)
          }
        } catch {
          fallback()
        }
      }
      stream.addEventListener("activity", receiveActivity)
      stream.addEventListener("patch", receiveActivity)
      stream.addEventListener("closed", () => {
        if (current()) invalidate()
      })
      stream.onerror = fallback
    }

    runtime.current = {
      retry: () => queueRead(0, true),
      statusChanged: (previous) => {
        const next = monitor.current
        const terminal = !["running", "pendingInit", "unknown"].includes(
          next.status,
        )
        if (
          (next.status !== previous.status && terminal)
          || (previous.parentBusy && !next.parentBusy)
        ) {
          if (next.status !== previous.status && terminal)
            setChildActivity(null)
          queueRead(0, true)
        } else if (!connectedLive && active()) queueRead(4000)
      },
    }
    const visibilityChanged = () => {
      if (document.hidden) {
        stopTimer()
        closeStream()
        inFlight?.abort()
        inFlight = null
        setFetching(false)
      } else if (!disposed) connect()
    }
    document.addEventListener("visibilitychange", visibilityChanged)
    connect()
    return () => {
      disposed = true
      document.removeEventListener("visibilitychange", visibilityChanged)
      runtime.current = null
      stopTimer()
      closeStream()
      inFlight?.abort()
      inFlight = null
    }
  }, [parentThreadId, childId, csrf, onClose, onUnauthorized])

  const rendered = new Map(
    (detail?.available ? detail.messages : []).map((item) => [item.id, item]),
  )
  for (const item of overlay) {
    const saved = rendered.get(item.id)
    const text =
      item.role === "tool" && item.complete && saved?.role === "tool" ?
        mergeToolMetrics(item.text, saved.text)
      : item.text
    rendered.set(item.id, {
      id: item.id,
      role: item.role,
      text: item.partial ? "… " + text : text,
      ...(item.generatedImage && { generatedImage: item.generatedImage }),
    })
  }
  const messages = [...rendered.values()]

  return (
    <dialog
      className="subagent-detail-dialog"
      ref={dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.currentTarget === event.target) onClose()
      }}
    >
      <div className="subagent-detail-content">
        <header className="subagent-detail-header">
          <button
            type="button"
            className="icon-button"
            ref={backButton}
            aria-label="Back to Subagents"
            onClick={onClose}
          >
            <Icon name="back" />
          </button>
          <div>
            <p className="eyebrow">Subagent · Read only</p>
            <h2 id={titleId}>{agent.name}</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close subagent details"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="subagent-detail-scroll">
          <section className="subagent-detail-meta">
            <span className={"agent-status " + agent.status}>
              {agentStatusLabels[agent.status]}
            </span>
            {(agent.model || agent.effort) && (
              <p
                className="detail-model"
                title="Model and reasoning effort reported by Codex (requested in v1, resolved in v2)"
              >
                {[agent.model, agent.effort].filter(Boolean).join(" · ")}
              </p>
            )}
            {agent.prompt && (
              <div className="detail-assignment">
                <strong>Assignment</strong>
                <p>{agent.prompt}</p>
              </div>
            )}
          </section>
          <h3 className="subagent-detail-label">
            Recent read-only history{" "}
            {nativeLive && (
              <span className="subagent-live-indicator">
                <span className="dot online" />
                Live activity
              </span>
            )}
          </h3>
          {loading && (
            <p className="detail-placeholder" role="status">
              Loading subagent history…
            </p>
          )}
          {error && (
            <div className="detail-notice" role="alert">
              <p>{error}</p>
              <button
                type="button"
                disabled={fetching}
                onClick={() => runtime.current?.retry()}
              >
                Retry
              </button>
            </div>
          )}
          {!loading && detail && !detail.available && (
            <div className="detail-notice">
              <p>
                {detail.reason ?
                  detailUnavailableText[detail.reason]
                : "Subagent history is unavailable."}
              </p>
              <button
                type="button"
                disabled={fetching}
                onClick={() => runtime.current?.retry()}
              >
                Retry
              </button>
            </div>
          )}
          {!loading && detail?.available && messages.length === 0 && (
            <p className="detail-placeholder">No activity reported yet.</p>
          )}
          {messages.map((message) =>
            message.role === "status" && message.text === "Thought" ?
              <ThoughtMarker key={message.id} detail />
            : <article
                key={message.id}
                className={"message detail-message " + message.role}
              >
                <div className="message-label">
                  <Icon
                    name={
                      message.role === "tool" ? "command"
                      : message.role === "status" ?
                        "status"
                      : "terminal"
                    }
                  />
                  {
                    {
                      user: "Parent input",
                      assistant: "Subagent",
                      tool: "Tool activity",
                      status: "Status",
                    }[message.role]
                  }
                </div>
                <div className="message-content">
                  {message.role === "assistant" || message.generatedImage ?
                    <MessageText
                      threadId={parentThreadId}
                      childId={childId}
                      messageId={message.id}
                      text={message.text}
                      generatedImage={message.generatedImage}
                      projectId={projectId}
                      csrf={csrf}
                      onUnauthorized={onUnauthorized}
                      streaming={
                        childActivity === "responding"
                        && message === messages.at(-1)
                      }
                    />
                  : message.text}
                </div>
              </article>,
          )}
          {childActivity && <ActivityIndicator activity={childActivity} />}
        </div>
        <footer className="subagent-detail-footer">
          <Icon name="lock" /> Read-only child activity · Your main conversation
          continues
        </footer>
      </div>
    </dialog>
  )
}
