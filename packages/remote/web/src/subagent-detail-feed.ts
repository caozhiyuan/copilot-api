import type {
  SubagentDetail,
  SubagentLiveItem,
  SubagentLiveUpdate,
  SubagentStatus,
} from "../../src/server/codex"
import {
  applySubagentPatch,
  type SubagentPatch,
} from "../../src/subagent-patch"
import { HttpError, api } from "./api"
import { type VisibleTurnActivity, turnActivity } from "./Message"
import {
  emptyDetailOverlay,
  reconcileDetail,
  visibleOverlay,
} from "./subagent-detail-state"

export type DetailMonitor = { status: SubagentStatus; parentBusy: boolean }
export type DetailScope = {
  parentThreadId: string
  childId: string
  csrf: string
  onClose: () => void
  onUnauthorized: () => void
}
export type DetailView = {
  detail: SubagentDetail | null
  overlay: SubagentLiveItem[]
  nativeLive: boolean
  childActivity: VisibleTurnActivity | null
  error: string
  loading: boolean
  fetching: boolean
}

const POLL_MS = 4000
const INITIAL_MS = 7000

export class SubagentDetailFeed {
  private disposed = false
  private source: EventSource | null = null
  private awaitingInitial = false
  private connectedLive = false
  private initialReceived = false
  private initialTimer: ReturnType<typeof setTimeout> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private inFlight: AbortController | null = null
  private forcedRead = false
  private overlay = emptyDetailOverlay()
  private seenSettled = 0

  private scope: DetailScope
  private monitor: () => DetailMonitor
  private publish: (patch: Partial<DetailView>) => void

  constructor(
    scope: DetailScope,
    monitor: () => DetailMonitor,
    publish: (patch: Partial<DetailView>) => void,
  ) {
    this.scope = scope
    this.monitor = monitor
    this.publish = publish
  }

  start() {
    document.addEventListener("visibilitychange", this.visibilityChanged)
    this.connect()
  }

  dispose() {
    this.disposed = true
    document.removeEventListener("visibilitychange", this.visibilityChanged)
    this.stopTimer()
    this.closeStream()
    this.abortRead()
  }

  retry() {
    this.queueRead(0, true)
  }

  statusChanged(previous: DetailMonitor) {
    const next = this.monitor()
    const terminal = !["running", "pendingInit", "unknown"].includes(
      next.status,
    )
    if (
      (next.status !== previous.status && terminal)
      || (previous.parentBusy && !next.parentBusy)
    ) {
      if (next.status !== previous.status && terminal)
        this.publish({ childActivity: null })
      this.retry()
    } else if (!this.connectedLive && this.active()) this.queueRead()
  }

  private active() {
    const { status, parentBusy } = this.monitor()
    return (
      parentBusy
      || status === "running"
      || status === "pendingInit"
      || status === "unknown"
    )
  }

  private visible() {
    return !this.disposed && !document.hidden
  }

  private stopTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private clearInitialTimer() {
    if (this.initialTimer !== undefined) clearTimeout(this.initialTimer)
    this.initialTimer = undefined
  }

  private closeStream() {
    this.clearInitialTimer()
    this.source?.close()
    this.source = null
    this.awaitingInitial = false
    this.connectedLive = false
    this.publish({ nativeLive: false, childActivity: null })
  }

  private abortRead() {
    this.inFlight?.abort()
    this.inFlight = null
  }

  private invalidate(unauthorized = false) {
    this.dispose()
    this.publish({ detail: null, overlay: [] })
    if (unauthorized) this.scope.onUnauthorized()
    else this.scope.onClose()
  }

  private resetOverlay() {
    this.overlay = emptyDetailOverlay()
    this.seenSettled = 0
    this.publish({ overlay: [], childActivity: null })
  }

  private validDetail(result: SubagentDetail) {
    return (
      result?.parentThreadId === this.scope.parentThreadId
      && result.agent?.id === this.scope.childId
    )
  }

  private canRead() {
    return (
      this.visible()
      && !this.awaitingInitial
      && !this.inFlight
      && (this.forcedRead || (!this.connectedLive && this.active()))
    )
  }

  private queueRead(delay = POLL_MS, force = false) {
    if (force) this.forcedRead = true
    if (!this.canRead()) return
    this.stopTimer()
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.read()
    }, delay)
  }

  private async read() {
    if (!this.canRead()) return
    const controller = new AbortController()
    this.inFlight = controller
    const mustRead = this.forcedRead
    const watermark = this.overlay.base?.revision ?? -1
    this.forcedRead = false
    let delayed = false
    this.publish({ fetching: true })
    try {
      const { parentThreadId, childId, csrf } = this.scope
      const result = await api<SubagentDetail>(
        "subagents/read",
        { parentThreadId, childId },
        csrf,
        controller.signal,
      )
      if (!this.visible() || controller.signal.aborted) return
      if (!this.validDetail(result)) {
        this.invalidate()
        return
      }
      this.initialReceived = true
      this.publish({ detail: result, error: "" })
      if (!result.available) {
        this.closeStream()
        this.resetOverlay()
        delayed = true
      } else {
        this.overlay = reconcileDetail(this.overlay, result, watermark)
        this.publish({ overlay: visibleOverlay(this.overlay) })
      }
    } catch (reason: unknown) {
      if (!this.visible() || controller.signal.aborted) return
      delayed = this.readFailed(reason, mustRead)
    } finally {
      if (this.inFlight === controller) {
        this.inFlight = null
        if (this.visible() && !controller.signal.aborted) {
          this.publish({ loading: false, fetching: false })
          if (this.forcedRead) this.queueRead(delayed ? POLL_MS : 0)
          else if (!this.source && this.active() && !delayed) this.connect()
          else this.queueRead()
        }
      }
    }
  }

  private readFailed(reason: unknown, mustRead: boolean) {
    if (reason instanceof HttpError && reason.status === 401) {
      this.invalidate(true)
    } else if (
      reason instanceof HttpError
      && reason.status === 409
      && reason.code === "busy"
    ) {
      // Aborting a browser read cannot cancel an already-started native
      // read. Busy is temporary, never proof of revoked authorization.
      this.forcedRead ||= mustRead || this.active()
      this.publish({ error: "History read is busy. Retrying shortly." })
      return true
    } else if (
      reason instanceof HttpError
      && [403, 404, 409].includes(reason.status)
    ) {
      this.invalidate()
    } else {
      this.publish({ error: "Unable to refresh subagent details. Try again." })
      return true
    }
    return false
  }

  private connect() {
    if (!this.visible() || this.source || this.inFlight) return
    this.stopTimer()
    this.resetOverlay()
    const { parentThreadId, childId } = this.scope
    const address =
      "/api/subagents/events?"
      + new URLSearchParams({
        parentThreadId,
        childId,
        patch: "1",
      }).toString()
    const stream = new EventSource(address)
    this.source = stream
    this.awaitingInitial = true
    this.connectedLive = false
    this.publish({ fetching: true })
    const current = () => this.visible() && this.source === stream
    const fallback = () => {
      if (!current()) return
      this.closeStream()
      // EventSource hides HTTP status; a bounded POST can distinguish a
      // transient busy read from revoked authentication or project scope.
      this.queueRead(this.initialReceived ? POLL_MS : 0, true)
    }
    this.initialTimer = setTimeout(fallback, INITIAL_MS)
    stream.addEventListener("detail", (event: MessageEvent<string>) => {
      if (!current()) return
      try {
        this.receiveDetail(JSON.parse(event.data) as SubagentDetail)
      } catch {
        fallback()
      }
    })
    const receiveActivity = (event: MessageEvent<string>) => {
      if (!current()) return
      try {
        if (
          !this.receiveActivity(
            JSON.parse(event.data) as SubagentLiveUpdate | SubagentPatch,
            event.type === "patch",
          )
        )
          fallback()
      } catch {
        fallback()
      }
    }
    stream.addEventListener("activity", receiveActivity)
    stream.addEventListener("patch", receiveActivity)
    stream.addEventListener("closed", () => {
      if (current()) this.invalidate()
    })
    stream.onerror = fallback
  }

  private receiveDetail(result: SubagentDetail) {
    if (!this.validDetail(result)) {
      this.invalidate()
      return
    }
    this.clearInitialTimer()
    this.awaitingInitial = false
    this.initialReceived = true
    this.resetOverlay()
    this.publish({ detail: result, error: "", loading: false, fetching: false })
    if (!result.available) {
      this.closeStream()
      this.queueRead()
    } else if (this.forcedRead) this.queueRead(0)
    else this.queueRead()
  }

  private receiveActivity(
    frame: SubagentLiveUpdate | SubagentPatch,
    patch: boolean,
  ) {
    if (
      frame.parentThreadId !== this.scope.parentThreadId
      || frame.childId !== this.scope.childId
    ) {
      this.invalidate()
      return true
    }
    const previous = this.overlay.base
    const update =
      patch ?
        applySubagentPatch(previous, frame as SubagentPatch)
      : (frame as SubagentLiveUpdate)
    if (!update) return false
    if (update.revision <= (previous?.revision ?? -1)) return true
    this.overlay = { ...this.overlay, base: update }
    // Only the verified live child feed may report a transient phase.
    this.publish({
      childActivity: turnActivity(update.activity),
      overlay: visibleOverlay(this.overlay),
    })
    // The revision-zero initial snapshot is only a baseline; a nonzero
    // revision is evidence of an observed native event, not a timer.
    if (update.revision > 0) {
      this.connectedLive = true
      this.publish({ nativeLive: true })
      if (!this.forcedRead) this.stopTimer()
    }
    if (update.settled > this.seenSettled) {
      this.seenSettled = update.settled
      this.queueRead(0, true)
    }
    return true
  }

  private visibilityChanged = () => {
    if (document.hidden) {
      this.stopTimer()
      this.closeStream()
      this.abortRead()
      this.publish({ fetching: false })
    } else if (!this.disposed) this.connect()
  }
}
