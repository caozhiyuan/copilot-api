import { useCallback, useEffect, useRef, type MutableRefObject } from "react"
import type { Snapshot, Subagent } from "../../src/server/codex"
import {
  turnActivity,
  ActivityIndicator,
  ThoughtMarker,
  MessageContent,
} from "./Message"
import { Questions } from "./Questions"
import { Icon } from "./Icon"
import { TurnDiff } from "./TurnDiff"
import { CompactSelect } from "./CompactSelect"

export function MessageList({
  state,
  active,
  preparing,
  pendingFirstMessage,
  selectedProject,
  canNavigate,
  onProject,
  csrf,
  onUnauthorized,
  live,
  canWrite,
  keepBottom,
  onChooseSession,
  onAgent,
  action,
}: {
  state: Snapshot | null
  active: Snapshot["draft"] | undefined
  preparing: boolean
  pendingFirstMessage?: string
  selectedProject: string
  canNavigate: boolean
  onProject: (projectId: string) => void
  csrf?: string
  onUnauthorized: () => void
  live: boolean
  canWrite: boolean
  keepBottom: MutableRefObject<boolean>
  onChooseSession: () => void
  onAgent?: (agent: Subagent, trigger: HTMLButtonElement) => void
  action: (path: string, data: object) => Promise<boolean>
}) {
  const conversation = useRef<HTMLDivElement>(null)
  const scrollToBottom = useCallback(() => {
    const node = conversation.current
    if (node && keepBottom.current) node.scrollTop = node.scrollHeight
  }, [keepBottom])
  useEffect(scrollToBottom, [state, pendingFirstMessage, scrollToBottom])
  const preview =
    active && csrf ?
      { projectId: active.projectId, threadId: active.id, csrf, onUnauthorized }
    : undefined
  const summaries = new Map(
    state?.diffSummaries?.map((diff) => [diff.messageId, diff]),
  )
  const current = state?.diffSummaries?.find((diff) => diff.live)
  // Use the same keyed row when the final status replaces the live preview.
  const messages: Snapshot["messages"] | undefined =
    current && state ?
      [
        ...state.messages,
        {
          id: current.messageId,
          role: "status" as const,
          text: "Changes so far",
        },
      ]
    : state?.messages
  const activity =
    (
      live
      && active
      && state?.busy
      && !state.approvals.some((item) => item.threadId === active.id)
      && !state.messages.some(
        (message) =>
          message.role === "status" && message.text === "Compacting context…",
      )
    ) ?
      turnActivity(state.activity)
    : null

  return (
    <div
      className="conversation"
      ref={conversation}
      onScroll={(event) => {
        const node = event.currentTarget
        keepBottom.current =
          node.scrollHeight - node.scrollTop - node.clientHeight < 100
      }}
    >
      {!active && !preparing && pendingFirstMessage === undefined && (
        <div className="empty">
          <div className="empty-icon">
            <Icon name="terminal" />
          </div>
          <h2>
            {state ? "Your workspace, anywhere." : "Connecting to Codex…"}
          </h2>
          <p>
            {state ?
              "Start a new conversation or pick up where you left off."
            : "Waiting for the workspace to connect."}
          </p>
          {state && (
            <div className="home-project">
              {state.activeThreadId === null && (
                <CompactSelect
                  label="Project"
                  value={selectedProject}
                  choices={state.projects.map(({ id, name }) => ({
                    value: id,
                    label: name,
                  }))}
                  emptyLabel="No projects"
                  leadingIcon={<Icon name="folder" />}
                  fitWithin={conversation}
                  disabled={!canNavigate}
                  onChange={onProject}
                />
              )}
              <button className="mobile-only" onClick={onChooseSession}>
                Choose a session
              </button>
            </div>
          )}
        </div>
      )}
      {(preparing
        || (active
          && messages?.length === 0
          && pendingFirstMessage === undefined)) && (
        <div className="empty">
          <div className="empty-icon">
            <Icon name="terminal" />
          </div>
          <h2>What are we working on?</h2>
          <p>Send your first message to Codex.</p>
        </div>
      )}
      {pendingFirstMessage !== undefined && (
        <>
          <article className="message user">
            <div className="message-content">{pendingFirstMessage}</div>
          </article>
          {!activity && (
            <div className="turn-activity" role="status">
              <span className="activity-dot" aria-hidden="true" />
              Starting conversation…
            </div>
          )}
        </>
      )}
      {active
        && state
        && messages?.flatMap((message, index, rows) => [
          // The live Diff is the synthetic last row. Keep the transient
          // activity in the same position as the completed Thought marker.
          current && index === rows.length - 1 && activity ?
            <ActivityIndicator key="live-diff-activity" activity={activity} />
          : null,
          message.role === "status" && message.text === "Thought" ?
            <ThoughtMarker key={"message:" + message.id} />
          : <article
              className={"message " + message.role}
              key={"message:" + message.id}
            >
              {message.role !== "user" && (
                <div className="message-label">
                  <Icon
                    name={
                      message.role === "assistant" ? "terminal"
                      : message.role === "tool" ?
                        "command"
                      : "status"
                    }
                  />
                  {
                    {
                      user: "You",
                      assistant: "Codex",
                      tool: "Tool activity",
                      status: "Status",
                    }[message.role]
                  }
                </div>
              )}
              <MessageContent
                message={message}
                agents={live ? state.subagents : undefined}
                onAgent={onAgent}
                preview={preview}
                streaming={
                  activity === "responding" && message === state.messages.at(-1)
                }
                onFlush={scrollToBottom}
              />
              {live
                && csrf
                && message.role === "status"
                && (summaries.has(message.id)
                  || state.diffMessageIds?.includes(message.id)) && (
                  <TurnDiff
                    key={active.id}
                    summary={summaries.get(message.id)}
                    threadId={active.id}
                    messageId={message.id}
                    csrf={csrf}
                    onUnauthorized={onUnauthorized}
                  />
                )}
            </article>,
        ])}
      {state?.approvals
        .filter((item) => item.threadId === active?.id)
        .map((item) =>
          item.questions ?
            <Questions
              key={item.id}
              questions={item.questions}
              disabled={!canWrite}
              onAnswer={(answers) =>
                void action("answers", {
                  threadId: item.threadId,
                  approvalId: item.id,
                  answers,
                })
              }
            />
          : <section className="approval" key={item.id}>
              <div className="approval-heading">
                <Icon name="lock" /> <h2>Approval required</h2>
              </div>
              <p>{item.kind}</p>
              <pre>{item.description}</pre>
              <div className="actions">
                <button
                  disabled={!canWrite}
                  className="primary"
                  onClick={() =>
                    void action("approval", {
                      threadId: item.threadId,
                      approvalId: item.id,
                      decision: "accept",
                    })
                  }
                >
                  Allow once
                </button>
                <button
                  disabled={!canWrite}
                  onClick={() =>
                    void action("approval", {
                      threadId: item.threadId,
                      approvalId: item.id,
                      decision: "decline",
                    })
                  }
                >
                  Decline
                </button>
              </div>
            </section>,
        )}
      {!current && activity && <ActivityIndicator activity={activity} />}
    </div>
  )
}
