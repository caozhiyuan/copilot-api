import type { SubagentDetail, SubagentLiveUpdate } from "../codex/types"

export function publicSubagentDetail(detail: SubagentDetail): SubagentDetail {
  return {
    parentThreadId: detail.parentThreadId,
    agent: {
      id: detail.agent.id,
      name: detail.agent.name,
      status: detail.agent.status,
      model: detail.agent.model,
      effort: detail.agent.effort,
      prompt: detail.agent.prompt,
      ...(detail.agent.contextUsage && {
        contextUsage: {
          usedTokens: detail.agent.contextUsage.usedTokens,
          windowTokens: detail.agent.contextUsage.windowTokens,
        },
      }),
    },
    available: detail.available,
    messages:
      detail.available ?
        detail.messages.map(({ id, role, text }) => ({ id, role, text }))
      : [],
    ...(detail.available
      && detail.legacyTurnId && { legacyTurnId: detail.legacyTurnId }),
    ...(detail.reason && { reason: detail.reason }),
  }
}

export function publicSubagentActivity(
  update: SubagentLiveUpdate,
): SubagentLiveUpdate {
  return {
    parentThreadId: update.parentThreadId,
    childId: update.childId,
    revision: update.revision,
    settled: update.settled,
    ...(update.activity && { activity: update.activity }),
    items: update.items.map(
      ({ id, turnId, role, text, partial, complete, revision }) => ({
        id,
        turnId,
        role,
        text,
        partial,
        complete,
        revision,
      }),
    ),
  }
}
