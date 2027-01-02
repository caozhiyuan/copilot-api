import type { Message } from "./server/codex/types"

export type PreviewSource = {
  threadId: string
  messageId: string
  history?: boolean
  childId?: string
}

const textFile =
  /\.(?:txt|md|mdx|rst|log|csv|tsv|jsonl?|ya?ml|toml|xml|html?|css|scss|less|vue|svelte|[cm]?[jt]sx?|py|java|kt|go|rs|c|cc|cpp|h|hpp|cs|swift|rb|php|sql|sh|bash|ps1|bat|diff|patch|graphql|proto|ini|properties|gradle|dart|lua|r|scala)$/i

export function previewKind(path: string) {
  const name = path.split(/[\\/]/).at(-1) ?? ""
  if (/\.(?:png|jpe?g|webp|gif)$/i.test(name)) return "image"
  if (
    textFile.test(name)
    || /^(?:README|LICENSE|Dockerfile|Makefile)$/i.test(name)
  )
    return "text"
}

export type FileReference = {
  value: string
  path: string
  line: number
  kind: "image" | "text"
}

type ReferenceSource = "markdown" | "absolute" | "citation" | "generated"

export function parseFileReference(
  value: string,
  source: ReferenceSource,
): FileReference | undefined {
  if (source === "absolute" || source === "generated") {
    if (
      value.length > 4096
      || !/^(?:\/(?![\\/])|[a-z]:[\\/])/i.test(value)
      || /\p{Cc}/u.test(value)
    )
      return
  }
  if (source === "markdown") {
    try {
      value = decodeURIComponent(value)
    } catch {
      return
    }
  }
  value = value.replace(/^file:\/\/\//i, "/").replace(/^\/([a-z]:[\\/])/i, "$1")
  // Native citations and saved image paths are literal, including percent signs.
  const suffix =
    source === "markdown" || source === "absolute" ?
      /(?::|#L)(\d+)(?::\d+|-L?\d+)?$/i.exec(value)
    : null
  const path = suffix ? value.slice(0, suffix.index) : value
  const kind = previewKind(path)
  if (
    !kind
    || (source === "generated" && kind !== "image")
    || /^[\\/]{2}|[?#\n\r]/.test(path)
    || path.replace(/^[a-z]:[\\/]/i, "").includes(":")
    || path.split(/[\\/]/).includes("..")
  )
    return
  return { value, path, line: suffix ? Number(suffix[1]) : 0, kind }
}

export function generatedImageReference(message: Message) {
  if (
    message.role === "status"
    && message.imageStatus === "completed"
    && message.generatedImage
  )
    return parseFileReference(message.generatedImage, "generated")
}

// Bound a complete filename on both sides rather than linking a prefix of a
// larger path or the path component of a URL. Parentheses may contain part
// of a filename, but never the next path in e.g. "/tmp/README (/tmp/a.txt)".
export const absoluteFile =
  /(?<![^\s("'（【：，、])(?:\/(?![\\/])|[a-z]:[\\/])(?:[\p{L}\p{N}_.%\\/~-]| (?!\/)|\([\p{L}\p{N}_.% ~-]{0,255}\)){0,4096}?(?:\.\w{1,12}|(?<=[\\/])(?:README|LICENSE|Dockerfile|Makefile))(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?(?=$|[\s)"'）】，。！？、：,;!]|\.(?:\s|$))/giu
