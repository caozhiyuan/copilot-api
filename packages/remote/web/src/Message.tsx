import {
  isValidElement,
  memo,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import Markdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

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

function CodeBlock({ children }: { children?: ReactNode }) {
  const [feedback, setFeedback] = useState("")
  const code =
    isValidElement<{ className?: string; children?: string }>(children) ?
      children.props
    : undefined
  const language = code?.className?.replace(/^language-/, "").slice(0, 40)
  // The Markdown renderer adds one trailing newline to non-empty code blocks.
  const text = code?.children?.replace(/\n$/, "") ?? ""

  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(""), 2000)
    return () => clearTimeout(timer)
  }, [feedback])

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setFeedback("Copied")
    } catch {
      setFeedback("Copy failed")
    }
  }

  return (
    <div className="code-block">
      <div className="code-header">
        <span className="code-language">{language || "Text"}</span>
        <button
          type="button"
          disabled={!text}
          onClick={copy}
          aria-live="polite"
        >
          {feedback || "Copy"}
        </button>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  )
}

const components: Components = {
  pre: CodeBlock,
  table: ({ children }) => (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  ),
  // Never fetch model-provided images or open paths relative to the Remote host.
  img: ({ alt }) => (
    <span className="muted">{alt ? `[Image: ${alt}]` : "[Image]"}</span>
  ),
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ?
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    : <>{children}</>,
}

const MarkdownBody = memo(function MarkdownBody({ text }: { text: string }) {
  return (
    <div className="prose">
      <Markdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {text}
      </Markdown>
    </div>
  )
})

export const MessageText = memo(function MessageText({
  text,
  streaming = false,
  onFlush,
}: {
  text: string
  streaming?: boolean
  onFlush?: () => void
}) {
  const sample = streaming && text.length >= 4096 ? text : null
  const [shown, setShown] = useState(sample)
  const latest = useRef(sample)
  const pending =
    sample !== null
    && shown !== null
    && sample !== shown
    && sample.startsWith(shown)

  // Coalesce appends without postponing the timer for every delta. Short
  // replies, corrections and the final authoritative text render immediately.
  useEffect(() => {
    latest.current = sample
    if (!pending) setShown(sample)
  }, [sample, pending])
  useEffect(() => {
    if (!pending) return
    const timer = window.setTimeout(() => setShown(latest.current), 180)
    return () => window.clearTimeout(timer)
  }, [pending, shown])
  useEffect(() => {
    if (shown !== null) onFlush?.()
  }, [shown, onFlush])

  return <MarkdownBody text={pending ? shown : text} />
})
