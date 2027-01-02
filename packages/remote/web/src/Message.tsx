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

import type {
  Message,
  Subagent,
  TurnActivity,
} from "../../src/server/codex/types"
import { Icon } from "./Icon"
import { FilePreview, type PreviewContext } from "./FilePreview"
import { fileCitations } from "../../src/file-citations"
import { filePaths } from "../../src/file-paths"
import {
  generatedImageReference,
  type FileReference,
} from "../../src/file-preview"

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
  // Never fetch external images or navigate to local paths.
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

type OpenPreview = (file: FileReference) => void

function PreviewLink({
  file,
  onOpen,
  children,
}: {
  file: FileReference
  onOpen: OpenPreview
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className="file-link"
      title={file.value}
      aria-haspopup="dialog"
      onClick={() => onOpen(file)}
    >
      <Icon name={file.kind === "image" ? "image" : "file"} />
      {children}
    </button>
  )
}

const MarkdownBody = memo(function MarkdownBody({
  text,
  preview,
}: {
  text: string
  preview?: OpenPreview
}) {
  return (
    <div className="prose">
      <Markdown
        remarkPlugins={
          preview ? [remarkGfm, [fileCitations, text]] : [remarkGfm]
        }
        rehypePlugins={preview ? [filePaths] : []}
        components={{
          ...components,
          button: ({ node, children }) => {
            const file = node?.data?.fileReference
            return file && preview ?
                <PreviewLink file={file} onOpen={preview}>
                  {children}
                </PreviewLink>
              : <>{children}</>
          },
        }}
        skipHtml
      >
        {text}
      </Markdown>
    </div>
  )
})

type StreamingProps = { streaming?: boolean; onFlush?: () => void }

export const MessageText = memo(function MessageText({
  text,
  preview,
  streaming = false,
  onFlush,
}: StreamingProps & { text: string; preview?: OpenPreview }) {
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

  return <MarkdownBody text={pending ? shown : text} preview={preview} />
})

export function MessageContent({
  message,
  preview,
  streaming,
  onFlush,
  agents,
  onAgent,
}: StreamingProps & {
  message: Message
  agents?: Subagent[]
  onAgent?: (agent: Subagent, trigger: HTMLButtonElement) => void
  preview?: PreviewContext
}) {
  const [file, setFile] = useState<FileReference>()
  const { role, text, id } = message
  const context =
    id && preview?.threadId && preview.projectId && preview.csrf ?
      preview
    : undefined
  const image = generatedImageReference(message)
  // A correction can replace or withdraw a saved image on the same message.
  const stale = file && role !== "assistant" && file.path !== image?.path
  if (stale) setFile(undefined)
  return (
    <div className="message-content">
      {role === "assistant" ?
        <MessageText
          text={text}
          preview={context ? setFile : undefined}
          streaming={streaming}
          onFlush={onFlush}
        />
      : image ?
        <div>{text}</div>
      : text}
      {message.agentActivity && message.agentLabel && (
        <div>
          {(message.agentIds ?? (message.agentId ? [message.agentId] : [])).map(
            (id, index) => {
              const agent = agents?.find((entry) => entry.id === id)
              const fallback =
                message.agentIds ? id.slice(0, 8) : message.agentLabel
              return (
                <span key={id}>
                  {index > 0 && ", "}
                  {agent && onAgent ?
                    <>
                      <button
                        type="button"
                        className="file-link"
                        aria-label={`Read ${agent.name} activity details`}
                        onClick={(event) => onAgent(agent, event.currentTarget)}
                      >
                        {agent.name}
                      </button>
                      {!message.agentIds && (agent.model || agent.effort) && (
                        <span>
                          {" "}
                          ·{" "}
                          {[agent.model, agent.effort]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      )}
                    </>
                  : fallback}
                </span>
              )
            },
          )}
          {!message.agentIds && !message.agentId && message.agentLabel}
        </div>
      )}
      {context && image && (
        <PreviewLink file={image} onOpen={setFile}>
          View image
        </PreviewLink>
      )}
      {context && file && !stale && (
        <FilePreview
          {...context}
          messageId={id}
          reference={file}
          onClose={() => setFile(undefined)}
        />
      )}
    </div>
  )
}
