import type { FormEvent, MutableRefObject } from "react"
import type { Snapshot } from "../../src/server/codex"
import { type Session, HttpError, uncertainDelivery, api } from "./api"
import type { useComposer } from "./useComposer"
import type { useConversationStream } from "./useConversationStream"

export type MessageRetry = {
  threadId: string
  originalDraftId?: string
  payload: string
  requestId: string
  uncertain?: "transport" | "dispatch_unknown"
}
export type PendingFirstMessage = {
  draftId: string | null
  projectId?: string
  text: string
}
type HomeSend = {
  path: "messages"
  content: ReturnType<ReturnType<typeof useComposer>["messageContent"]>
  preview: string
  requestId: string
}

export type HomeGoal = {
  path: "goal"
  data: object
  onDraft: (draftId: string) => void
}

export type DraftTransition = {
  threadId: string
  originalDraftId: string
}

export type SteerRetry = {
  threadId: string
  expectedTurnId: string
  text: string
  requestId: string
  uncertain?: "transport" | "dispatch_unknown"
}

type ActionRefs = {
  actionPending: MutableRefObject<boolean>
  steerPending: MutableRefObject<boolean>
  retry: MutableRefObject<MessageRetry | null>
  steerRetry: MutableRefObject<SteerRetry | null>
  goalDraft: MutableRefObject<DraftTransition | null>
  currentThread: MutableRefObject<string | null>
  keepBottom: MutableRefObject<boolean>
}

// The App owns these refs so SSE and session resets can invalidate in-flight
// responses. Action functions capture the same render's state as before.
export function createConversationActions({
  state,
  session,
  working,
  composer,
  refs,
  stream,
  applySnapshot,
  setError,
  setWorking,
  setSteering,
  setPendingFirstMessage,
  setSendingFirstMessage,
  projectAllowed,
}: {
  state: Snapshot | null
  session: Session | null
  working: boolean
  composer: Pick<
    ReturnType<typeof useComposer>,
    | "canSend"
    | "homeProject"
    | "canSwitch"
    | "canSteer"
    | "draft"
    | "setDraft"
    | "clearDraft"
    | "messageContent"
  >
  refs: ActionRefs
  stream: ReturnType<typeof useConversationStream>
  applySnapshot: (snapshot: Snapshot, preserveHomeDraft?: boolean) => void
  setError: (text: string) => void
  setWorking: (working: boolean) => void
  setSteering: (steering: boolean) => void
  setPendingFirstMessage: (pending: PendingFirstMessage | null) => void
  setSendingFirstMessage: (sending: boolean) => void
  projectAllowed: (projectId: string) => boolean
}) {
  const {
    actionPending,
    steerPending,
    retry,
    steerRetry,
    goalDraft,
    currentThread,
    keepBottom,
  } = refs
  const { selectedView, viewEpoch, selectView, resetSession } = stream
  const { canSend, canSwitch, canSteer, draft, setDraft, clearDraft } = composer

  async function dispatchMessage(
    path: string,
    data: object,
    csrf: string,
    epoch: number,
  ) {
    const ack = await api<Pick<
      Snapshot,
      "activeThreadId" | "materializedDraftId"
    > | null>(path, data, csrf)
    if (viewEpoch.current !== epoch) return false
    // Never apply a partial acknowledgement as a conversation snapshot.
    const promotion = ack ?? state
    if (
      selectedView.current
      && promotion?.activeThreadId
      && promotion.materializedDraftId === selectedView.current
    )
      selectView(promotion.activeThreadId)
    return true
  }

  async function action(
    path: string,
    data: object,
    onError: (message: string, code?: string) => void = setError,
    homeStart?: HomeSend | HomeGoal,
  ): Promise<boolean> {
    if (actionPending.current || working || !session?.csrf) return false
    actionPending.current = true
    setWorking(true)
    setError("")
    let epoch = viewEpoch.current
    const initiatedThread = currentThread.current
    try {
      if (path === "messages" || path === "goal")
        return await dispatchMessage(path, data, session.csrf, epoch)
      const received = await api<Snapshot | null>(
        path,
        data,
        session.csrf,
        path === "threads" ? AbortSignal.timeout(30_000) : undefined,
      )
      if (path === "logout-all") return true
      if (viewEpoch.current !== epoch) return path === "threads/remove"
      if (
        path === "threads"
        || path === "threads/select"
        || path === "history/resume"
      ) {
        if (
          !received?.activeThreadId
          || (path === "threads"
            && (received.draft?.id !== received.activeThreadId
              || !("projectId" in data)
              || received.draft.projectId !== data.projectId))
          || (path !== "threads"
            && (!("threadId" in data)
              || data.threadId !== received.activeThreadId))
        ) {
          onError("Conversation is unavailable.")
          return false
        }
        if (homeStart) {
          if (!received.draft || !projectAllowed(received.draft.projectId)) {
            onError(
              "Project is no longer available. Choose a project before retrying.",
            )
            return false
          }
          const threadId = received.activeThreadId
          if (homeStart.path === "messages") {
            retry.current = {
              threadId,
              originalDraftId: threadId,
              payload: JSON.stringify(homeStart.content),
              requestId: homeStart.requestId,
            }
            setPendingFirstMessage({
              draftId: threadId,
              text: homeStart.preview,
            })
          } else {
            goalDraft.current = { threadId, originalDraftId: threadId }
            homeStart.onDraft(threadId)
          }
          // Keep the original input and request ID when installing this exact
          // authorized draft. Hold the same action lock across both requests.
          applySnapshot(received, true)
          selectView(threadId)
          epoch = viewEpoch.current
          path = homeStart.path
          return await dispatchMessage(
            path,
            homeStart.path === "messages" ?
              { threadId, ...homeStart.content, requestId: homeStart.requestId }
            : { ...homeStart.data, threadId },
            session.csrf,
            epoch,
          )
        }
        applySnapshot(received)
        selectView(received.activeThreadId)
      } else if (
        (path === "threads/archive" || path === "threads/remove")
        && "threadId" in data
        && data.threadId === initiatedThread
      ) {
        if (received) applySnapshot(received)
        selectView(null)
      }
      return true
    } catch (reason: unknown) {
      if (viewEpoch.current !== epoch) return false
      if (reason instanceof HttpError && reason.status === 401) resetSession()
      const uncertain = uncertainDelivery(reason)
      if (path === "messages" && uncertain && retry.current)
        retry.current.uncertain = uncertain
      onError(
        reason instanceof Error ? reason.message : "Request failed",
        reason instanceof HttpError ? reason.code : undefined,
      )
      return false
    } finally {
      actionPending.current = false
      setWorking(false)
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (actionPending.current || steerPending.current || !state) return
    if (state.busy) {
      if (!canSteer || !state.activeTurnId || !state.activeThreadId) return
      // An SSE start may beat a lost HTTP response. Steer uses a different
      // request ID, so the normal message deduplication cannot protect it.
      if (
        retry.current?.uncertain
        && retry.current.threadId === state.activeThreadId
      ) {
        if (
          !window.confirm(
            "The previous message may already have run. Send this as an additional instruction?",
          )
        )
          return
        retry.current = null
      }
      await steer(state.activeThreadId, state.activeTurnId)
      return
    }
    if (
      !canSend
      || !canSwitch
      || (!state.activeThreadId && !composer.homeProject)
    )
      return
    if (
      steerRetry.current?.uncertain
      && !window.confirm(
        "An earlier steering message may already have been delivered. Check the conversation. Send this as a new message?",
      )
    )
      return
    steerRetry.current = null
    goalDraft.current = null
    const threadId = state.activeThreadId
    const content = composer.messageContent()
    const payload = JSON.stringify(content)
    if (typeof crypto.randomUUID !== "function") {
      setError("Remote requires a secure browser context (HTTPS or loopback).")
      return
    }
    const preview = [
      ...(content.text ? [content.text] : []),
      ...(content.images ?? []).map(() => "[Image]"),
    ].join("\n")
    if (!threadId) {
      const projectId = composer.homeProject
      const requestId = crypto.randomUUID()
      keepBottom.current = true
      setSendingFirstMessage(true)
      setPendingFirstMessage({ draftId: null, projectId, text: preview })
      if (
        await action("threads", { projectId }, setError, {
          path: "messages",
          content,
          requestId,
          preview,
        })
      ) {
        clearDraft()
        retry.current = null
      } else setPendingFirstMessage(null)
      setSendingFirstMessage(false)
      return
    }
    if (
      // A transport retry can reuse the same message ID. Only a confirmed
      // dispatch_unknown needs a new ID and explicit permission to replay.
      retry.current?.uncertain === "dispatch_unknown"
      && retry.current.payload === payload
      && retry.current.threadId === threadId
    ) {
      if (
        !window.confirm(
          "The previous message may already have run. Send it again?",
        )
      )
        return
      retry.current = null
    }
    if (
      retry.current?.payload !== payload
      || retry.current.threadId !== threadId
    ) {
      retry.current = {
        threadId,
        originalDraftId: state.draft?.id === threadId ? threadId : undefined,
        payload,
        requestId: crypto.randomUUID(),
      }
    }
    keepBottom.current = true
    const firstMessage = state.draft?.id === threadId && !state.messages.length
    if (firstMessage) {
      setSendingFirstMessage(true)
      setPendingFirstMessage({
        draftId: threadId,
        text: preview,
      })
    }
    if (
      await action("messages", {
        threadId,
        ...content,
        requestId: retry.current.requestId,
      })
    ) {
      clearDraft()
      retry.current = null
    } else if (firstMessage) setPendingFirstMessage(null)
    if (firstMessage) setSendingFirstMessage(false)
  }

  async function steer(threadId: string, expectedTurnId: string) {
    if (steerPending.current || actionPending.current || !session?.csrf) return
    if (typeof crypto.randomUUID !== "function") {
      setError("Remote requires a secure browser context (HTTPS or loopback).")
      return
    }
    const previous = steerRetry.current
    const sameRequest =
      previous?.threadId === threadId
      && previous.expectedTurnId === expectedTurnId
      && previous.text === draft
    const reuse = sameRequest && previous.uncertain !== "dispatch_unknown"
    if (
      previous?.uncertain
      && !window.confirm(
        reuse ?
          "The steering message may already have been delivered. Retry the same request?"
        : "The earlier steering message may already have been delivered. Send a new instruction anyway?",
      )
    )
      return
    const pending: NonNullable<typeof steerRetry.current> =
      reuse ? previous : (
        {
          threadId,
          expectedTurnId,
          text: draft,
          requestId: crypto.randomUUID(),
        }
      )
    steerRetry.current = pending
    keepBottom.current = true
    steerPending.current = true
    setSteering(true)
    setError("")
    try {
      await api(
        "steer",
        {
          threadId,
          expectedTurnId,
          text: pending.text,
          requestId: pending.requestId,
        },
        session.csrf,
      )
      if (steerRetry.current === pending) {
        setDraft("")
        steerRetry.current = null
      }
    } catch (reason: unknown) {
      if (steerRetry.current !== pending) return
      if (reason instanceof HttpError && reason.status === 401) {
        resetSession()
      } else {
        const uncertain = uncertainDelivery(reason)
        if (uncertain) {
          pending.uncertain = uncertain
          setError(
            "Steering may already have been delivered. Check the conversation before retrying.",
          )
        } else if (
          reason instanceof HttpError
          && reason.code === "stale_turn"
        ) {
          setError(
            "That turn has ended or changed. Your message was kept; review it before sending again.",
          )
        } else {
          setError(reason instanceof Error ? reason.message : "Request failed")
        }
      }
    } finally {
      steerPending.current = false
      setSteering(false)
    }
  }

  return { action, send }
}
