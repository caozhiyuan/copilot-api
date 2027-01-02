import type { Subagent, SubagentStatus } from "../../src/server/codex"
import { Icon } from "./Icon"
import { ContextUsage } from "./ContextUsage"

export const agentStatusLabels: Record<SubagentStatus, string> = {
  unknown: "Unknown",
  pendingInit: "Starting",
  running: "Running",
  interrupted: "Interrupted",
  completed: "Completed",
  errored: "Failed",
  shutdown: "Shutdown",
  closed: "Closed",
  notFound: "Not found",
}

export function SubagentPanel({
  agents,
  onSelect,
  disabled,
}: {
  agents: Subagent[]
  disabled: boolean
  onSelect: (agent: Subagent, trigger: HTMLButtonElement) => void
}) {
  const running = agents.filter((agent) => agent.status === "running").length
  const starting = agents.filter(
    (agent) => agent.status === "pendingInit",
  ).length
  const failed = agents.filter((agent) => agent.status === "errored").length
  const statusOrder: Record<SubagentStatus, number> = {
    running: 0,
    pendingInit: 1,
    errored: 2,
    interrupted: 3,
    unknown: 4,
    notFound: 5,
    shutdown: 6,
    closed: 6,
    completed: 7,
  }
  const ordered = [...agents].sort(
    (left, right) =>
      statusOrder[left.status] - statusOrder[right.status]
      || left.name.localeCompare(right.name),
  )
  return (
    <section className="subagents-panel" aria-label="Subagents">
      <details className="subagents-card">
        <summary>
          <Icon name="agents" />
          <strong>Subagents</strong>
          <span className="subagent-count" role="status">
            {running > 0 && (
              <span className="agent-count-running">
                <span className="dot online" />
                {running} running
              </span>
            )}
            {starting > 0 && <span>{starting} starting</span>}
            {failed > 0 && (
              <span className="agent-count-failed">{failed} failed</span>
            )}
            <span>{agents.length} total</span>
          </span>
          <Icon name="chevron" />
        </summary>
        <ul className="subagent-list">
          {ordered.map((agent) => (
            <li key={agent.id} className="subagent-row">
              <button
                type="button"
                className="subagent-row-button"
                disabled={disabled}
                aria-label={`Read ${agent.name} details`}
                onClick={(event) => onSelect(agent, event.currentTarget)}
              >
                <div className="subagent-row-title">
                  <span className="subagent-avatar">
                    <Icon name="terminal" />
                  </span>
                  <strong className="subagent-name" title={agent.name}>
                    {agent.name}
                  </strong>
                  <span className={"agent-status " + agent.status}>
                    {agentStatusLabels[agent.status]}
                  </span>
                  <Icon name="chevron-right" />
                </div>
                {(agent.model || agent.effort) && (
                  <p
                    className="subagent-meta"
                    title="Model and reasoning effort reported by Codex (requested in v1, resolved in v2)"
                  >
                    {[agent.model, agent.effort].filter(Boolean).join(" · ")}
                  </p>
                )}
                {agent.contextUsage && (
                  <p className="subagent-meta">
                    <ContextUsage usage={agent.contextUsage} />
                  </p>
                )}
                {agent.prompt && (
                  <p className="subagent-assignment">{agent.prompt}</p>
                )}
              </button>
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}
