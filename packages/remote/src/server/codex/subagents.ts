import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { truncationSuffix } from "../../subagent-history"
import type {
  SavedThread,
  Message,
  SubagentStatus,
  Subagent,
  SubagentDetail,
  SubagentLiveItem,
  SubagentFeed,
  SubagentReadReason,
  RecordValue,
  ReadOnlyCall,
  ContextUsage,
} from "./types"
import { SubagentReadError, RemoteActionError } from "./errors"
import {
  object,
  string,
  array,
  preview,
  samePath,
  assertProjectPath,
} from "./values"
import {
  MAX_SUBAGENT_MESSAGES,
  MAX_SUBAGENT_TRANSCRIPT,
  clipLiveText,
  completedThought,
  finishImageGeneration,
  historyMessages,
} from "./messages"
import { reasoningEvent, TurnActivityTracker } from "./activity"
import type { ConversationState } from "./state"

type LiveFeed = {
  parent: SavedThread
  childId: string
  epoch: number
  metadataRevision: symbol
  process: ChildProcessWithoutNullStreams
  notify: () => void
  revision: number
  settled: number
  turnId: string | null
  settledTurns: Set<string>
  activity: TurnActivityTracker
  initializing?: {
    turns: Map<string, TurnActivityTracker>
    thoughts: Set<SubagentLiveItem>
  }
  items: Map<string, SubagentLiveItem>
}
const MAX_SUBAGENTS = 50
const MAX_SUBAGENT_FEEDS = 8
function subagentStatus(value: unknown): SubagentStatus | null {
  switch (value) {
    case "pendingInit":
    case "running":
    case "interrupted":
    case "completed":
    case "errored":
    case "shutdown":
    case "notFound":
      return value
    default:
      return null
  }
}

type SubagentHost = {
  child: () => ChildProcessWithoutNullStreams | null
  threads: () => readonly SavedThread[]
  refreshProjects: () => Promise<void>
  readOnlyCall: ReadOnlyCall
  state: (id: string) => ConversationState | undefined
  saved: (id: string) => SavedThread
  threadAllowed: (thread: SavedThread) => boolean
  changed: (state: ConversationState) => void
  invalidate: (state: ConversationState) => void
}

export class CodexSubagents {
  private subagentFeeds = new Set<LiveFeed>()

  private readonly host: SubagentHost

  constructor(host: SubagentHost) {
    this.host = host
  }

  private updateSubagent(
    state: ConversationState,
    rawId: unknown,
    update: Partial<Omit<Subagent, "id">>,
    resolved = false,
  ) {
    const id = string(rawId)
    if (!id || id.length > 128 || id === state.id) return
    const entry = state.subagents.get(id)
    const previous = entry?.agent ?? {
      id,
      name: id.slice(0, 8),
      status: "unknown" as const,
      model: null,
      effort: null,
      prompt: null,
    }
    // V1 spawn reports requested metadata; V2 lifecycle reports resolved
    // fields. A late V1 tool completion must not overwrite resolved values.
    const model =
      !resolved && entry?.resolvedModel ?
        previous.model
      : (update.model ?? previous.model)
    const effort =
      !resolved && entry?.resolvedEffort ?
        previous.effort
      : (update.effort ?? previous.effort)
    state.subagents.set(id, {
      ...entry,
      metadataRevision: entry?.metadataRevision ?? Symbol(),
      agent: { ...previous, ...update, model, effort },
      resolvedModel: !!entry?.resolvedModel || (resolved && !!update.model),
      resolvedEffort: !!entry?.resolvedEffort || (resolved && !!update.effort),
    })
    if (state.subagents.size > MAX_SUBAGENTS) {
      const oldest = state.subagents.keys().next().value
      if (oldest) {
        state.subagents.delete(oldest)
        for (const feed of this.subagentFeeds) {
          if (feed.parent.id === state.id && feed.childId === oldest)
            this.closeSubagentFeed(feed, true)
        }
      }
    }
  }

  private acceptLifecycleItem(
    state: ConversationState,
    id: string,
    item: RecordValue,
    started: boolean | undefined,
  ) {
    const entry = state.subagents.get(id)
    const itemId = string(item.id)
    if (!itemId || itemId.length > 128 || entry?.completedItems?.has(itemId))
      return false
    if (started === true || item.status === "inProgress") return false
    return true
  }

  private recordCompleted(
    state: ConversationState,
    id: string,
    item: RecordValue,
    turnId?: string,
  ) {
    const entry = state.subagents.get(id)
    if (!entry) return
    if (
      turnId
      && (item.kind === "started"
        || (item.status === "completed"
          && (item.tool === "spawnAgent" || item.tool === "resumeAgent")))
    )
      entry.parentTurnId = turnId
    const itemId = string(item.id)
    const completed = (entry.completedItems ??= new Set())
    completed.add(itemId)
    if (completed.size > MAX_SUBAGENT_MESSAGES)
      completed.delete(completed.values().next().value!)
  }

  private finishChildActivity(
    state: ConversationState,
    id: string,
    clearFeeds = true,
  ) {
    const entry = state.subagents.get(id)
    if (!entry) return
    if (entry.childTurnId) {
      const settled = (entry.settledChildTurns ??= new Set())
      settled.add(entry.childTurnId)
      if (settled.size > MAX_SUBAGENT_MESSAGES)
        settled.delete(settled.values().next().value!)
      delete entry.childTurnId
    }
    if (!clearFeeds) return
    for (const feed of this.subagentFeeds) {
      if (
        feed.parent.id !== state.id
        || feed.childId !== id
        || (!feed.turnId && !feed.initializing)
      )
        continue
      if (feed.turnId) {
        feed.settledTurns.add(feed.turnId)
        if (feed.settledTurns.size > MAX_SUBAGENT_MESSAGES)
          feed.settledTurns.delete(feed.settledTurns.values().next().value!)
      }
      feed.turnId = null
      feed.activity.reset()
      feed.settled++
      feed.revision++
      this.notifyFeed(feed)
    }
  }

  lateLifecycle(state: ConversationState, item: RecordValue, turnId: string) {
    if (
      item.type !== "subAgentActivity"
      || (item.kind !== "completed" && item.kind !== "interrupted")
    )
      return false
    const id = string(item.agentThreadId)
    const entry = state.subagents.get(id)
    if (!entry || entry.parentTurnId !== turnId) return false
    if (!this.acceptLifecycleItem(state, id, item, false)) return false
    this.subagentItem(state, item, false, turnId)
    return true
  }

  subagentItem(
    state: ConversationState,
    item: RecordValue,
    started?: boolean,
    turnId?: string,
  ) {
    if (item.type === "collabAgentToolCall") {
      // Only calls issued by the active parent may describe its participants.
      if (!state.id || item.senderThreadId !== state.id) return
      const states = object(item.agentsStates)
      const ids = new Set([
        ...array(item.receiverThreadIds).slice(0, MAX_SUBAGENTS).map(string),
        ...Object.keys(states).slice(0, MAX_SUBAGENTS),
      ])
      const model = item.tool === "spawnAgent" ? preview(item.model, 128) : null
      const effort =
        item.tool === "spawnAgent" ? preview(item.reasoningEffort, 32) : null
      const prompt = preview(item.prompt, 256)
      for (const id of ids) {
        if (!this.acceptLifecycleItem(state, id, item, started)) continue
        const entry = state.subagents.get(id)
        let status =
          Object.hasOwn(states, id) ?
            subagentStatus(object(states[id]).status)
          : null
        // Native V1 close reports the previous agent status, not shutdown.
        // "closed" describes the reported completed close action only.
        if (item.tool === "closeAgent") {
          if (!array(item.receiverThreadIds).includes(id)) continue
          if (item.status !== "completed") {
            this.recordCompleted(state, id, item, turnId)
            continue
          }
          status = status === "shutdown" ? "shutdown" : "closed"
        } else if (
          (entry?.agent.status === "closed"
            || entry?.agent.status === "shutdown"
            || entry?.childTurnId)
          && !(item.tool === "resumeAgent" && item.status === "completed")
          && status !== "shutdown"
        ) {
          status = null
        }
        this.updateSubagent(state, id, {
          ...(status ? { status } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(prompt ? { prompt } : {}),
        })
        this.recordCompleted(state, id, item, turnId)
        if (status === "closed" || status === "shutdown")
          this.finishChildActivity(state, id)
      }
    } else if (item.type === "subAgentActivity") {
      const kind = item.kind
      if (
        kind !== "started"
        && kind !== "completed"
        && kind !== "interrupted"
        && kind !== "interacted"
      )
        return
      const id = string(item.agentThreadId)
      if (!this.acceptLifecycleItem(state, id, item, started)) return
      const previousEntry = state.subagents.get(id)
      const previous = previousEntry?.agent.status
      const status =
        (
          previous === "closed"
          || previous === "shutdown"
          || previousEntry?.childTurnId
        ) ?
          null
        : kind === "started" ? "running"
        : kind === "completed" ? "completed"
        : kind === "interrupted" ? "interrupted"
        : null
      const name =
        previousEntry?.verifiedName ? null : (
          preview(
            string(item.agentPath).split(/[\\/]/).filter(Boolean).at(-1),
            128,
          )
        )
      const model = preview(item.model, 128)
      const effort = preview(item.reasoningEffort, 32)
      this.updateSubagent(
        state,
        id,
        {
          ...(name ? { name } : {}),
          ...(status ? { status } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        },
        true,
      )
      this.recordCompleted(state, id, item, turnId)
      if (status === "completed" || status === "interrupted")
        this.finishChildActivity(state, id)
    }
  }

  private authorizedParents(childId: string) {
    return this.host.threads().flatMap((parent) => {
      const state = this.host.state(parent.id)
      if (
        !state?.loaded
        || state.invalidated
        || state.draft
        || !state.subagents.has(childId)
        || !this.host.threadAllowed(parent)
      )
        return []
      return [{ parent, state, entry: state.subagents.get(childId)! }]
    })
  }

  observeChildContextUsage(params: RecordValue, usage: ContextUsage) {
    const childId = string(params.threadId)
    const turnId = string(params.turnId)
    if (!childId || !turnId || turnId.length > 128) return
    for (const { state, entry } of this.authorizedParents(childId)) {
      // Metadata provenance and the exact active child turn are required.
      // Never infer occupancy from cumulative usage or accept late settled turns.
      if (
        !entry.verified
        || entry.childTurnId !== turnId
        || entry.settledChildTurns?.has(turnId)
      )
        continue
      const previous = entry.agent.contextUsage
      if (
        previous?.usedTokens === usage.usedTokens
        && previous.windowTokens === usage.windowTokens
      )
        continue
      this.updateSubagent(state, childId, { contextUsage: usage })
      this.host.changed(state)
    }
  }

  private observeChildTurn(method: string, params: RecordValue) {
    if (method !== "turn/started" && method !== "turn/completed") return
    const childId = string(params.threadId)
    const turn = object(params.turn)
    const turnId = string(turn.id)
    if (!turnId || turnId.length > 128) return
    for (const { state, entry } of this.authorizedParents(childId)) {
      if (!entry.verified || entry.settledChildTurns?.has(turnId)) continue
      if (method === "turn/started") {
        if (entry.childTurnId === turnId) continue
        this.finishChildActivity(state, childId, false)
        entry.childTurnId = turnId
        this.updateSubagent(state, childId, {
          status: "running",
          contextUsage: undefined,
        })
      } else {
        if (entry.childTurnId !== turnId) {
          // Record an observed completion even if this subscriber missed the
          // start. A replayed start must not revive a settled child turn.
          const settled = (entry.settledChildTurns ??= new Set())
          settled.add(turnId)
          if (settled.size > MAX_SUBAGENT_MESSAGES)
            settled.delete(settled.values().next().value!)
          continue
        }
        const status = string(turn.status)
        this.finishChildActivity(state, childId, false)
        this.updateSubagent(state, childId, {
          status:
            status === "completed" ? "completed"
            : status === "interrupted" ? "interrupted"
            : status === "failed" ? "errored"
            : "unknown",
        })
      }
      this.host.changed(state)
    }
  }

  private feedAllowed(feed: LiveFeed): boolean {
    const state = this.host.state(feed.parent.id)
    return (
      this.subagentFeeds.has(feed)
      && this.host.child() === feed.process
      && state?.subagentEpoch === feed.epoch
      && !state.invalidated
      && state.subagents.get(feed.childId)?.metadataRevision
        === feed.metadataRevision
      && this.host.threadAllowed(feed.parent)
      && this.host
        .threads()
        .some(
          (parent) =>
            parent.id === feed.parent.id
            && parent.projectId === feed.parent.projectId
            && samePath(parent.path, feed.parent.path),
        )
    )
  }

  private notifyFeed(feed: LiveFeed) {
    // Consumer callbacks must never interrupt the native parent event loop.
    try {
      feed.notify()
    } catch {
      this.closeSubagentFeed(feed)
    }
  }

  private closeSubagentFeed(feed: LiveFeed, notify = false) {
    if (!this.subagentFeeds.delete(feed)) return
    delete feed.initializing
    feed.items.clear()
    feed.settledTurns.clear()
    feed.activity.reset()
    if (notify) this.notifyFeed(feed)
  }

  clearSubagentFeeds(parentId?: string) {
    for (const feed of this.subagentFeeds) {
      if (!parentId || feed.parent.id === parentId)
        this.closeSubagentFeed(feed, true)
    }
  }

  validateLiveFeedMetadata(method: string, params: RecordValue) {
    // Official v0.180 metadata notifications report actual cwd (and, on
    // thread/started, the exact parent). Invalidate on a confirmed change.
    const started = method === "thread/started"
    const metadata = object(started ? params.thread : params.threadSettings)
    const id = string(started ? metadata.id : params.threadId)
    if (!id) return
    const state = this.host.state(id)
    const parent = this.host.threads().find((entry) => entry.id === id)
    if (
      state
      && parent
      && (("cwd" in metadata && !samePath(string(metadata.cwd), parent.path))
        || (started
          && "parentThreadId" in metadata
          && metadata.parentThreadId !== null))
    ) {
      this.host.invalidate(state)
    }
    if (started && typeof metadata.parentThreadId === "string") {
      const parentId = metadata.parentThreadId
      const parent = this.host.threads().find((entry) => entry.id === parentId)
      const owner = this.host.state(parentId)
      if (
        parent
        && owner?.loaded
        && !owner.invalidated
        && !owner.draft
        && metadata.ephemeral === false
        && samePath(string(metadata.cwd), parent.path)
        && this.host.threadAllowed(parent)
      ) {
        const name =
          preview(metadata.agentNickname, 128)
          ?? preview(metadata.agentRole, 128)
        this.updateSubagent(owner, id, name ? { name } : {})
        const entry = owner.subagents.get(id)
        if (entry) {
          entry.verified = true
          if (name) entry.verifiedName = true
          this.host.changed(owner)
        }
      }
    }
    for (const { parent, state: owner, entry } of this.authorizedParents(id)) {
      if (
        ("cwd" in metadata && !samePath(string(metadata.cwd), parent.path))
        || (started
          && (metadata.parentThreadId !== parent.id
            || metadata.ephemeral === true))
      ) {
        entry.metadataRevision = Symbol()
        entry.verified = false
        delete entry.verifiedName
        this.finishChildActivity(owner, id, false)
        if (entry.agent.contextUsage) {
          this.updateSubagent(owner, id, { contextUsage: undefined })
          this.host.changed(owner)
        }
      }
    }
    for (const feed of this.subagentFeeds) {
      if (id !== feed.childId && id !== feed.parent.id) continue
      if (
        ("cwd" in metadata && !samePath(string(metadata.cwd), feed.parent.path))
        || (started
          && id === feed.childId
          && (("parentThreadId" in metadata
            && metadata.parentThreadId !== feed.parent.id)
            || metadata.ephemeral === true))
      )
        this.closeSubagentFeed(feed, true)
    }
  }

  receiveSubagentEvent(method: string, params: RecordValue) {
    const childId = string(params.threadId)
    if (!childId) return
    for (const feed of this.subagentFeeds) {
      if (feed.childId !== childId) continue
      if (!this.feedAllowed(feed)) {
        this.closeSubagentFeed(feed, true)
        continue
      }
      if (method === "turn/started" || method === "turn/completed") {
        const id = string(object(params.turn).id)
        if (!id || id.length > 128 || feed.settledTurns.has(id)) continue
        if (method === "turn/started") {
          if (feed.turnId === id) continue
          feed.activity =
            feed.initializing?.turns.get(id) ?? new TurnActivityTracker()
          feed.turnId = id
        } else {
          feed.settled++
          feed.settledTurns.add(id)
          // Retain the ability to accept a late authoritative completion.
          const status = string(object(params.turn).status)
          for (const item of feed.items.values()) {
            if (item.turnId === id && finishImageGeneration(item, status))
              item.revision = feed.revision + 1
          }
          if (feed.settledTurns.size > MAX_SUBAGENT_MESSAGES) {
            const oldest = feed.settledTurns.values().next().value
            if (oldest) feed.settledTurns.delete(oldest)
          }
          if (feed.turnId === id) {
            feed.turnId = null
            feed.activity.reset()
          }
        }
        feed.revision++
        this.notifyFeed(feed)
        continue
      }
      const eventTurn = string(params.turnId)
      let activity = feed.turnId === eventTurn ? feed.activity : undefined
      // A late subscriber can receive deltas before the active turn query
      // returns. Retain bounded phase trackers, never raw reasoning events.
      const pending = !feed.turnId && !feed.settled && feed.initializing
      if (pending && eventTurn && eventTurn.length <= 128) {
        activity = pending.turns.get(eventTurn)
        if (!activity && pending.turns.size < MAX_SUBAGENT_MESSAGES) {
          activity = new TurnActivityTracker()
          pending.turns.set(eventTurn, activity)
        }
      }
      let thought: Message | undefined
      if (reasoningEvent(method, params)) {
        if (!activity) continue
        if (method === "item/completed")
          thought = completedThought(object(params.item), true)
        if (!thought) {
          if (activity.observe(method, params) && !pending) {
            feed.revision++
            this.notifyFeed(feed)
          }
          continue
        }
      }
      if (
        method !== "item/started"
        && method !== "item/completed"
        && method !== "item/agentMessage/delta"
        && method !== "item/plan/delta"
      )
        continue

      const item = object(params.item)
      const lifecycle = method === "item/started" || method === "item/completed"
      const id = thought?.id ?? string(lifecycle ? item.id : params.itemId)
      if (!id || id.length > 128) continue
      const old = feed.items.get(id)
      // A late duplicate start/delta cannot overwrite a canonical completion.
      if (old?.complete) continue
      let message: Message | undefined
      let partial = false
      const complete = method === "item/completed"
      if (!complete && feed.settledTurns.has(string(params.turnId))) continue
      const phaseChanged = activity?.observe(method, params)
      if (lifecycle) {
        message =
          thought
          ?? historyMessages([item], {
            delegationParentId: feed.parent.id,
            started: !complete,
          })[0]
        if (!message && method === "item/started") {
          // Native text starts often have an empty prefix.
          if (item.type === "agentMessage")
            message = { id, role: "assistant", text: "" }
          if (item.type === "plan")
            message = { id, role: "status", text: "Plan: " }
        }
        if (!message) {
          if (phaseChanged) {
            feed.revision++
            this.notifyFeed(feed)
          }
          continue
        }
        // A replayed start must not erase already observed deltas.
        if (method === "item/started" && old) {
          if (phaseChanged) {
            feed.revision++
            this.notifyFeed(feed)
          }
          continue
        }
      } else {
        const delta = string(params.delta)
        if (!delta || old?.text.endsWith(truncationSuffix)) continue
        const role = method === "item/plan/delta" ? "status" : "assistant"
        if (old && old.role !== role) continue
        partial = old?.partial ?? true
        message = {
          id,
          role,
          text: (old?.text ?? (role === "status" ? "Plan: " : "")) + delta,
        }
      }
      const turnId = string(params.turnId) || old?.turnId || feed.turnId
      const next: SubagentLiveItem = {
        ...message,
        ...(turnId && turnId.length <= 128 && { turnId }),
        text: clipLiveText(message.text),
        partial,
        complete,
        revision: feed.revision + 1,
      }
      if (
        old
        && old.text === next.text
        && old.imageStatus === next.imageStatus
        && old.generatedImage === next.generatedImage
        && old.complete === next.complete
        && old.partial === next.partial
        && !phaseChanged
      )
        continue
      feed.revision++
      feed.items.set(id, next)
      if (thought && pending) pending.thoughts.add(next)
      let size = [...feed.items.values()].reduce(
        (n, item) =>
          n
          + Buffer.byteLength(item.text)
          + Buffer.byteLength(item.generatedImage ?? ""),
        0,
      )
      for (const [key, item] of feed.items) {
        if (
          feed.items.size <= MAX_SUBAGENT_MESSAGES
          && size <= MAX_SUBAGENT_TRANSCRIPT
        )
          break
        feed.items.delete(key)
        feed.initializing?.thoughts.delete(item)
        size -=
          Buffer.byteLength(item.text)
          + Buffer.byteLength(item.generatedImage ?? "")
      }
      this.notifyFeed(feed)
    }
    this.observeChildTurn(method, params)
  }

  async watchSubagent(
    parentThreadId: string,
    childId: string,
    notify: () => void,
  ): Promise<SubagentFeed> {
    if (this.subagentFeeds.size >= MAX_SUBAGENT_FEEDS)
      throw new RemoteActionError("busy", "Too many subagent feeds")
    const state = this.host.state(parentThreadId)
    if (!state?.loaded)
      throw new RemoteActionError("unknown_thread", "Unknown subagent")
    const epoch = state.subagentEpoch
    const metadataRevision = state.subagents.get(childId)?.metadataRevision
    if (!metadataRevision)
      throw new RemoteActionError("unknown_thread", "Unknown subagent")
    const process = this.host.child()
    let registered: LiveFeed | undefined
    let ready = false
    const register = (): LiveFeed => {
      if (registered) return registered
      if (
        !process
        || this.host.child() !== process
        || this.host.state(parentThreadId) !== state
        || state.subagentEpoch !== epoch
        || state.subagents.get(childId)?.metadataRevision !== metadataRevision
      )
        throw new RemoteActionError("unknown_thread", "Unknown subagent")
      if (this.subagentFeeds.size >= MAX_SUBAGENT_FEEDS)
        throw new RemoteActionError("busy", "Too many subagent feeds")
      const feed: LiveFeed = {
        parent: this.host.saved(parentThreadId),
        childId,
        epoch,
        metadataRevision,
        process,
        // While initial history is being verified, receive native events but
        // do not expose them or call the subscriber until verification ends.
        notify: () => {
          if (ready) notify()
        },
        revision: 0,
        settled: 0,
        turnId: null,
        settledTurns: new Set(),
        activity: new TurnActivityTracker(),
        items: new Map(),
      }
      this.subagentFeeds.add(feed)
      registered = feed
      if (!this.feedAllowed(feed)) {
        this.closeSubagentFeed(feed)
        throw new RemoteActionError("unknown_thread", "Unknown subagent")
      }
      return feed
    }
    try {
      const detail = await this.readSubagentDetails(parentThreadId, childId, {
        active: () => {
          register().initializing = { turns: new Map(), thoughts: new Set() }
        },
        seed: (turnId) => {
          const feed = register()
          // A native start or completion received while the read was in
          // flight is newer than the queried snapshot. Never resurrect it.
          if (this.feedAllowed(feed) && !feed.turnId && !feed.settled) {
            feed.turnId = turnId
            feed.activity =
              feed.initializing?.turns.get(turnId) ?? feed.activity
            const entry = state.subagents.get(childId)
            if (
              entry?.verified
              && !entry.childTurnId
              && !entry.settledChildTurns?.has(turnId)
              && entry.agent.status !== "closed"
              && entry.agent.status !== "shutdown"
            ) {
              entry.childTurnId = turnId
              if (entry.agent.contextUsage) {
                this.updateSubagent(state, childId, { contextUsage: undefined })
                this.host.changed(state)
              }
            }
            if (feed.activity.phase !== "working") feed.revision++
          }
        },
      })
      if (!detail.available)
        throw new RemoteActionError(
          "read_rejected",
          "Subagent history unavailable",
        )
      const feed = register()
      if (!this.feedAllowed(feed))
        throw new RemoteActionError("unknown_thread", "Unknown subagent")
      // Only publish provisional markers for the verified turn. A native
      // completion during initialization wins over a stale query result.
      if (feed.initializing) {
        for (const thought of feed.initializing.thoughts) {
          if (thought.turnId !== feed.turnId) feed.items.delete(thought.id)
        }
        // Rejected provisional events alone must not disable history polling.
        if (
          !feed.items.size
          && feed.revision === feed.initializing.thoughts.size
        )
          feed.revision = 0
        delete feed.initializing
      }
      ready = true
      return {
        detail,
        snapshot: () => {
          if (!this.feedAllowed(feed)) {
            this.closeSubagentFeed(feed)
            return null
          }
          return {
            parentThreadId,
            childId,
            revision: feed.revision,
            settled: feed.settled,
            ...(feed.turnId && { activity: feed.activity.phase }),
            items: structuredClone([...feed.items.values()]),
          }
        },
        close: () => this.closeSubagentFeed(feed),
      }
    } catch (error) {
      if (registered) this.closeSubagentFeed(registered)
      throw error
    }
  }

  liveMessage(parentThreadId: string, childId: string, messageId: string) {
    for (const feed of this.subagentFeeds) {
      if (
        feed.parent.id === parentThreadId
        && feed.childId === childId
        && !feed.initializing
        && this.feedAllowed(feed)
      ) {
        const item = feed.items.get(messageId)
        if (item) return item
      }
    }
  }

  async readSubagent(
    parentThreadId: string,
    childId: string,
  ): Promise<SubagentDetail> {
    return this.readSubagentDetails(parentThreadId, childId)
  }

  private async readSubagentDetails(
    parentThreadId: string,
    childId: string,
    initialize?: { active: () => void; seed: (turnId: string) => void },
  ): Promise<SubagentDetail> {
    const state = this.host.state(parentThreadId)
    if (!state?.loaded)
      throw new RemoteActionError("unknown_thread", "Unknown subagent")
    if (state.readingSubagent || state.changing)
      throw new RemoteActionError("busy", "A history read is in progress")
    state.readingSubagent = true
    try {
      const child = this.host.child()
      const epoch = state.subagentEpoch
      const metadataRevision = state.subagents.get(childId)?.metadataRevision
      const check = (parentPath?: string) => {
        if (!child || this.host.child() !== child)
          throw new RemoteActionError("disconnected", "Codex is disconnected")
        if (
          this.host.state(parentThreadId) !== state
          || state.subagentEpoch !== epoch
          || state.invalidated
          || childId === parentThreadId
          || !state.subagents.has(childId)
        )
          throw new RemoteActionError("unknown_thread", "Unknown subagent")
        // A contradictory native metadata notification invalidates earlier
        // RPC responses, even when the final response already arrived.
        if (state.subagents.get(childId)?.metadataRevision !== metadataRevision)
          throw new RemoteActionError(
            "thread_mismatch",
            "Subagent metadata changed",
          )
        const parent = this.host.saved(parentThreadId)
        if (parentPath && !samePath(parent.path, parentPath))
          throw new RemoteActionError("project_changed", "Project path changed")
        return parent
      }
      const recheck = async (parentPath?: string) => {
        await this.host.refreshProjects()
        const parent = check(parentPath)
        await assertProjectPath(parent.path)
        return check(parent.path)
      }
      const parent = await recheck()
      const unavailable = async (
        reason: SubagentReadReason,
      ): Promise<SubagentDetail> => {
        await recheck(parent.path)
        return {
          parentThreadId,
          agent: structuredClone(state.subagents.get(childId)!.agent),
          available: false,
          messages: [],
          reason,
        }
      }
      const validateMetadata = (response: unknown) => {
        check(parent.path)
        const thread = object(object(response).thread)
        if (
          thread.id !== childId
          || thread.parentThreadId !== parentThreadId
          || !samePath(string(thread.cwd), parent.path)
        )
          throw new RemoteActionError(
            "thread_mismatch",
            "Subagent thread project or parent mismatch",
          )
        // The last access check resolved the same canonical parent cwd.
        return thread
      }
      const read = async (
        method: "thread/read" | "thread/items/list" | "thread/turns/list",
        params: RecordValue,
        unavailableReason: SubagentReadReason,
      ): Promise<{ response: unknown } | { unavailable: SubagentDetail }> => {
        await recheck(parent.path)
        let response: unknown
        try {
          response = await this.host.readOnlyCall(method, params)
        } catch (error) {
          // A concurrent switch/revocation must win over any read outcome.
          return {
            unavailable: await unavailable(
              error instanceof SubagentReadError ?
                error.reason
              : unavailableReason,
            ),
          }
        }
        await recheck(parent.path)
        return { response }
      }
      const metadata = await read(
        "thread/read",
        { threadId: childId, includeTurns: false },
        "metadata_unavailable",
      )
      if ("unavailable" in metadata) return metadata.unavailable
      const thread = validateMetadata(metadata.response)
      if (thread.ephemeral === true) return unavailable("history_unavailable")
      const active = object(thread.status).type === "active"
      if (active) initialize?.active()

      // Paginated stores support bounded items. Legacy stores explicitly reject
      // list_items; page only the latest turn instead of full includeTurns.
      const paginated = thread.historyMode === "paginated"
      const history =
        paginated ?
          await read(
            "thread/items/list",
            {
              threadId: childId,
              limit: MAX_SUBAGENT_MESSAGES,
              sortDirection: "desc",
              deferImages: true,
            },
            "history_unavailable",
          )
        : await read(
            "thread/turns/list",
            {
              threadId: childId,
              limit: 1,
              sortDirection: "desc",
              itemsView: "full",
              deferImages: true,
            },
            "history_unavailable",
          )
      if ("unavailable" in history) return history.unavailable
      const data = object(history.response).data
      if (!Array.isArray(data)) return unavailable("history_unavailable")
      const items =
        paginated ?
          data
            .slice(0, MAX_SUBAGENT_MESSAGES)
            .reverse()
            .map((entry: unknown) => object(entry).item)
        : array(object(data[0]).items)
      const legacyTurnId = !paginated && string(object(data[0]).id)
      let activeTurn = active && !paginated ? object(data[0]) : undefined
      if (active && paginated && initialize) {
        // Optional metadata-only probe: item pages do not expose turn status.
        // Older servers may reject this view; the history itself is still valid.
        const latest = await read(
          "thread/turns/list",
          {
            threadId: childId,
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
          "history_unavailable",
        )
        if ("response" in latest)
          activeTurn = object(array(object(latest.response).data)[0])
      }

      // Verify the child's own metadata again: its cwd must not have moved to
      // another project while a read was in flight.
      const finalMetadata = await read(
        "thread/read",
        { threadId: childId, includeTurns: false },
        "metadata_unavailable",
      )
      if ("unavailable" in finalMetadata) return finalMetadata.unavailable
      const finalThread = validateMetadata(finalMetadata.response)
      if (finalThread.ephemeral === true)
        return unavailable("history_unavailable")
      const entry = state.subagents.get(childId)!
      const name =
        preview(finalThread.agentNickname, 128)
        ?? preview(finalThread.agentRole, 128)
      if (name) this.updateSubagent(state, childId, { name })
      const verifiedEntry = state.subagents.get(childId)!
      verifiedEntry.verified = true
      if (name) verifiedEntry.verifiedName = true
      if (name && name !== entry.agent.name) this.host.changed(state)
      const stillActive = object(finalThread.status).type === "active"
      const messages = historyMessages(items, {
        delegationParentId: parentThreadId,
        active: stillActive,
      })
      const activeTurnId = string(activeTurn?.id)
      if (
        initialize
        && stillActive
        && activeTurn?.status === "inProgress"
        && activeTurnId
        && activeTurnId.length <= 128
      )
        initialize.seed(activeTurnId)
      return {
        parentThreadId,
        agent: structuredClone(state.subagents.get(childId)!.agent),
        available: true,
        ...(legacyTurnId && legacyTurnId.length <= 128 && { legacyTurnId }),
        messages,
      }
    } finally {
      state.readingSubagent = false
    }
  }
}
