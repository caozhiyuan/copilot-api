import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react"
import type { Snapshot } from "../../src/server/codex"
import {
  applySnapshotPatch,
  type SnapshotPatch,
} from "../../src/snapshot-patch"
import { type Session, HttpError, api } from "./api"

export function useConversationStream({
  session,
  setSession,
  setLive,
  currentThread,
  applySnapshot,
  clearSession,
  onScopeMismatch,
  onDisconnect,
  setError,
}: {
  session: Session | null
  setSession: (session: Session) => void
  setLive: (live: boolean) => void
  currentThread: MutableRefObject<string | null>
  applySnapshot: (snapshot: Snapshot) => void
  clearSession: () => void
  onScopeMismatch: () => void
  onDisconnect: () => void
  setError: (message: string) => void
}) {
  const [viewId, setViewId] = useState<string | null>(null)
  const [streamEpoch, setStreamEpoch] = useState(0)
  const selectedView = useRef<string | null>(null)
  const viewEpoch = useRef(0)
  const retryDelay = useRef(1000)
  const reconnecting = useRef(false)
  const selectView = useCallback(
    (id: string | null) => {
      if (selectedView.current !== id) {
        retryDelay.current = 1000
        selectedView.current = id
        viewEpoch.current++
        setViewId(id)
        setLive(false)
      }
    },
    [setLive],
  )

  const resetSession = useCallback(() => {
    retryDelay.current = 1000
    reconnecting.current = false
    clearSession()
    setLive(false)
    selectView(null)
    viewEpoch.current++
  }, [clearSession, selectView, setLive])

  useEffect(() => {
    if (!session?.authenticated) return
    let closed = false
    const epoch = viewEpoch.current
    const scopeIsCurrent = () =>
      !closed && viewEpoch.current === epoch && selectedView.current === viewId
    const query =
      viewId ?
        "?" + new URLSearchParams({ threadId: viewId, patch: "1" }).toString()
      : ""
    const connection = new EventSource("/api/events" + query)
    let retryTimer: number | undefined
    const restart = () => {
      if (!scopeIsCurrent()) return
      closed = true
      connection.close()
      setLive(false)
      setStreamEpoch((value) => value + 1)
    }
    const resume = () => {
      if (!document.hidden && connection.readyState === EventSource.CLOSED)
        restart()
    }
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("online", resume)
    // Each new EventSource starts with a full snapshot. Keep its baseline
    // synchronous even when React batches several frames into one render.
    let base: Snapshot | null = null
    let sequence = 0
    connection.addEventListener("state", (event: MessageEvent<string>) => {
      if (!scopeIsCurrent()) return
      try {
        const received = JSON.parse(event.data) as Snapshot
        if (
          received.activeThreadId !== viewId
          && received.activeThreadId !== null
          && (!viewId || received.materializedDraftId !== viewId)
          && !(
            viewId
            && received.activeThreadId === currentThread.current
            && !received.draft
            && !received.threads.some(
              (thread) => thread.id === received.activeThreadId,
            )
          )
        ) {
          // An unexpected scope must never leave stale private details visible.
          onScopeMismatch()
          selectView(null)
          setLive(false)
          return
        }
        base = received
        sequence = 0
        applySnapshot(received)
        if (viewId && received.activeThreadId === null) {
          // Revoked, archived or unavailable selection. Never keep its details.
          selectView(null)
          return
        }
        retryDelay.current = 1000
        // The earlier check may have failed while the browser was offline.
        if (reconnecting.current) {
          reconnecting.current = false
          checkSession()
        }
        setLive(true)
      } catch {
        base = null
        onDisconnect()
        setLive(false)
      }
    })
    connection.addEventListener("patch", (event: MessageEvent<string>) => {
      if (!scopeIsCurrent()) return
      try {
        const patch = JSON.parse(event.data) as SnapshotPatch
        const next = base && applySnapshotPatch(base, patch, sequence + 1)
        if (next && next.activeThreadId === currentThread.current) {
          base = next
          sequence++
          applySnapshot(next)
          return
        }
      } catch {
        // A malformed or out-of-sequence update requires a fresh baseline.
      }
      restart()
    })
    connection.onerror = () => {
      if (!scopeIsCurrent()) return
      base = null
      onDisconnect()
      setLive(false)
      // CONNECTING already has a native retry. Only a terminal close needs
      // a new EventSource. Keep backing off until a full state arrives.
      if (
        connection.readyState === EventSource.CLOSED
        && retryTimer === undefined
      ) {
        retryTimer = window.setTimeout(restart, retryDelay.current)
        retryDelay.current = Math.min(retryDelay.current * 2, 15_000)
      }
      reconnecting.current = true
      checkSession()
    }
    let sessionCheck = 0
    const checkSession = () => {
      const check = ++sessionCheck
      void api<Session>("session").then(
        (value) => {
          if (!scopeIsCurrent() || check !== sessionCheck) return
          if (!value.authenticated) {
            resetSession()
            setError("Session expired. Sign in again.")
          } else if (value.csrf && value.csrf !== session.csrf) {
            // Another tab signed in. Drop the previous session's private state.
            resetSession()
            setSession(value)
          }
        },
        (reason: unknown) => {
          if (
            scopeIsCurrent()
            && check === sessionCheck
            && reason instanceof HttpError
            && reason.status === 401
          ) {
            resetSession()
          }
        },
      )
    }
    return () => {
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("online", resume)
      window.clearTimeout(retryTimer)
      closed = true
      connection.close()
    }
  }, [
    session,
    setSession,
    streamEpoch,
    resetSession,
    applySnapshot,
    viewId,
    selectView,
    currentThread,
    onScopeMismatch,
    onDisconnect,
    setError,
    setLive,
  ])

  return { selectedView, viewEpoch, selectView, resetSession }
}
