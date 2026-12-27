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
  authenticated,
  setLive,
  currentThread,
  applySnapshot,
  clearSession,
  onScopeMismatch,
  onDisconnect,
  setError,
}: {
  authenticated: boolean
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
  const selectView = useCallback(
    (id: string | null) => {
      if (selectedView.current !== id) {
        selectedView.current = id
        viewEpoch.current++
        setViewId(id)
        setLive(false)
      }
    },
    [setLive],
  )

  const resetSession = useCallback(() => {
    clearSession()
    setLive(false)
    selectView(null)
    viewEpoch.current++
  }, [clearSession, selectView, setLive])

  useEffect(() => {
    if (!authenticated) return
    let closed = false
    const epoch = viewEpoch.current
    const scopeIsCurrent = () =>
      !closed && viewEpoch.current === epoch && selectedView.current === viewId
    const query =
      viewId ?
        "?" + new URLSearchParams({ threadId: viewId, patch: "1" }).toString()
      : ""
    const connection = new EventSource("/api/events" + query)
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
      closed = true
      connection.close()
      setLive(false)
      setStreamEpoch((value) => value + 1)
    })
    connection.onerror = () => {
      if (!scopeIsCurrent()) return
      base = null
      onDisconnect()
      setLive(false)
      void api<Session>("session").then(
        (value) => {
          if (scopeIsCurrent() && !value.authenticated) {
            resetSession()
            setError("Session expired. Sign in again.")
          }
        },
        (reason: unknown) => {
          if (
            scopeIsCurrent()
            && reason instanceof HttpError
            && reason.status === 401
          ) {
            resetSession()
          }
        },
      )
    }
    return () => {
      closed = true
      connection.close()
    }
  }, [
    authenticated,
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
