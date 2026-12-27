import type { TurnActivity } from "../../src/server/codex"

export type VisibleTurnActivity = Exclude<TurnActivity, "working">

export function turnActivity(value: unknown): VisibleTurnActivity | null {
  return value === "thinking" || value === "responding" ? value : null
}

const activityLabels: Record<VisibleTurnActivity, string> = {
  thinking: "Thinking…",
  responding: "Responding…",
}

export function ActivityIndicator({
  activity,
}: {
  activity: VisibleTurnActivity
}) {
  return (
    <div className="turn-activity" role="status" aria-live="polite">
      <span className="activity-dot" aria-hidden="true" />
      {activityLabels[activity]}
    </div>
  )
}

export function ThoughtMarker({ detail = false }: { detail?: boolean }) {
  return (
    <article className={"message status" + (detail ? " detail-message" : "")}>
      Thought
    </article>
  )
}

export function MessageText({ text }: { text: string }) {
  // Render fenced blocks as React text, not HTML. An unfinished fence can stream.
  const chunks: { code: boolean; language: string; lines: string[] }[] = []
  let chunk = { code: false, language: "", lines: [] as string[] }
  for (const line of text.split("\n")) {
    const fence = /^\s*`{3}(.*)$/.exec(line)
    if (fence && (!chunk.code || !fence[1].trim())) {
      if (chunk.lines.length) chunks.push(chunk)
      chunk = {
        code: !chunk.code,
        language: chunk.code ? "" : fence[1].trim().slice(0, 40),
        lines: [],
      }
    } else {
      chunk.lines.push(line)
    }
  }
  if (chunk.lines.length) chunks.push(chunk)
  return chunks.map((part, index) =>
    part.code ?
      <div className="code-block" key={index}>
        <span className="code-language">{part.language || "Text"}</span>
        <pre>
          <code>{part.lines.join("\n")}</code>
        </pre>
      </div>
    : <div className="prose" key={index}>
        {part.lines
          .join("\n")
          .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)
          .map((piece, inner) =>
            piece.startsWith("`") && piece.endsWith("`") && piece.length > 2 ?
              <code key={inner}>{piece.slice(1, -1)}</code>
            : (
              piece.startsWith("**") && piece.endsWith("**") && piece.length > 4
            ) ?
              <strong key={inner}>{piece.slice(2, -2)}</strong>
            : piece,
          )}
      </div>,
  )
}
