import type { Message } from "./types"
import { agentActivityMessage } from "./agent-activity-message"
import { object, string, array } from "./values"
import {
  MAX_TEXT,
  MAX_MESSAGES,
  MAX_TRANSCRIPT,
  clip,
  toolSummary,
  userMessageText,
  completedThought,
  finishImageGeneration,
  imageGenerationMessage,
  messageLength,
} from "./messages"
import type { ConversationState } from "./state"
import type { CodexSubagents } from "./subagents"

// Live notifications and restored history share the same item reducer.
export class CodexEventItems {
  private readonly subagents: CodexSubagents

  constructor(subagents: CodexSubagents) {
    this.subagents = subagents
  }

  upsert(state: ConversationState, message: Message) {
    const previous = state.messages.findIndex((m) => m.id === message.id)
    if (previous >= 0) state.messages[previous] = message
    else {
      state.messages.push(message)
    }
    let size = state.messages.reduce(
      (total, item) => total + messageLength(item),
      0,
    )
    while (state.messages.length > MAX_MESSAGES || size > MAX_TRANSCRIPT) {
      const removed = state.messages.shift()!
      state.diffs.delete(removed.id)
      size -= messageLength(removed)
    }
  }
  private contextCompaction(
    state: ConversationState,
    id: string,
    started: boolean,
    turnId?: string,
  ) {
    if (id.length > 128) return
    if (started) {
      // Ignore replayed start notifications for an already completed item.
      if (
        state.messages.some(
          (m) => m.id === id && m.text === "Context compaction completed",
        )
      )
        return
      state.pendingCompactions.set(id, turnId || null)
      if (state.pendingCompactions.size > MAX_MESSAGES)
        state.pendingCompactions.delete(
          state.pendingCompactions.keys().next().value!,
        )
      this.upsert(state, { id, role: "status", text: "Compacting context…" })
    } else {
      state.pendingCompactions.delete(id)
      // Completion is the protocol item's lifecycle, not proof of a particular
      // amount of compression (remote compaction may complete as a no-op).
      this.upsert(state, {
        id,
        role: "status",
        text: "Context compaction completed",
      })
    }
  }

  finishPendingItems(
    state: ConversationState,
    turnStatus: string,
    turnId?: string,
  ) {
    // A stopped turn can end without an item/completed notification.
    for (const message of state.messages)
      finishImageGeneration(message, turnStatus)
    for (const [id, itemTurnId] of state.pendingCompactions) {
      this.upsert(state, {
        id,
        role: "status",
        text:
          turnStatus === "interrupted" && turnId && itemTurnId === turnId ?
            "Context compaction interrupted"
          : "Context compaction ended without confirmation",
      })
    }
    state.pendingCompactions.clear()
  }
  item(
    state: ConversationState,
    value: unknown,
    started?: boolean,
    turnId?: string,
  ) {
    const item = object(value)
    const id = string(item.id)
    if (!id) return
    switch (item.type) {
      case "contextCompaction":
        this.contextCompaction(state, id, started === true, turnId)
        break
      case "reasoning": {
        // This path restores saved items; live reasoning is handled separately.
        const thought = completedThought(item)
        if (thought) this.upsert(state, thought)
        break
      }
      case "collabAgentToolCall":
      case "subAgentActivity": {
        const message = agentActivityMessage(item, state.id, started)
        if (
          message?.agentActivity === "pending"
          && state.messages.some(
            (m) => m.id === id && m.agentActivity === "terminal",
          )
        )
          break
        this.subagents.subagentItem(state, item, started, turnId)
        if (message) this.upsert(state, message)
        break
      }
      case "userMessage":
        this.upsert(state, {
          id,
          role: "user",
          text: clip(userMessageText(item.content)),
        })
        break
      case "agentMessage":
      case "plan": {
        const text = string(item.text)
        if (!started || (text && !state.messages.some((m) => m.id === id))) {
          this.upsert(state, { id, role: "assistant", text: clip(text) })
        }
        break
      }
      case "imageGeneration": {
        if (started === true && state.messages.some((m) => m.id === id)) break
        const generation = imageGenerationMessage(item, started)
        if (!generation) break
        if (started === undefined && (!state.busy || state.turnId !== turnId))
          finishImageGeneration(generation, "")
        this.upsert(state, generation)
        break
      }
      case "mcpToolCall":
      case "dynamicToolCall":
      case "commandExecution":
      case "webSearch":
        this.upsert(state, {
          id,
          role: "tool",
          text: toolSummary(item, started),
        })
        break
      case "fileChange": {
        const files = array(item.changes)
        const details = files.map((v) => {
          const change = object(v)
          const kind = object(change.kind)
          const action = string(kind.type)
          if (
            !string(change.path)
            || typeof change.diff !== "string"
            || !["add", "delete", "update"].includes(action)
            || (action === "update"
              && kind.move_path !== null
              && typeof kind.move_path !== "string")
          )
            return null
          const destination =
            action === "update" && typeof kind.move_path === "string" ?
              " → " + kind.move_path
            : ""
          return (
            action.toUpperCase()
            + ": "
            + string(change.path)
            + destination
            + "\n"
            + change.diff
          )
        })
        const patch = details.join("\n\n")
        if (
          started
          && details.length
          && details.every((v) => v !== null)
          && patch.length <= MAX_TEXT
        ) {
          state.patches.set(id, patch)
          if (state.patches.size > MAX_MESSAGES)
            state.patches.delete(state.patches.keys().next().value!)
        }
        this.upsert(state, {
          id,
          role: "tool",
          text: clip(
            "File changes: "
              + files.map((v) => string(object(v).path)).join(", ")
              + "\n"
              + string(item.status),
            4096,
          ),
        })
        break
      }
    }
  }
}
