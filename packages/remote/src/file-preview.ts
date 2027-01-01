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

export function locationOf(value: string) {
  const suffix = /(?::|#L)(\d+)(?::\d+|-L?\d+)?$/i.exec(value)
  const path = suffix ? value.slice(0, suffix.index) : value
  return { path, line: suffix ? Number(suffix[1]) : 0, kind: previewKind(path) }
}

export function localPath(value: string, encoded = false) {
  let path = value
  if (encoded || /^file:\/\/\//i.test(path)) {
    try {
      path = decodeURIComponent(path)
    } catch {
      return
    }
  }
  path = path.replace(/^file:\/\/\//i, "/").replace(/^\/([a-z]:[\\/])/i, "$1")
  const file = locationOf(path)
  if (
    file.kind
    && !/^[\\/]{2}|[?#\n\r]/.test(file.path)
    && !file.path.replace(/^[a-z]:[\\/]/i, "").includes(":")
    && !file.path.split(/[\\/]/).includes("..")
  )
    return path
}

// Bare paths must be absolute on POSIX or Windows. Relative paths still require
// an explicit Markdown link or native citation, and UNC/URL paths are excluded.
export function absoluteLocalPath(value: string) {
  if (
    value.length <= 4096
    && /^(?:\/(?![\\/])|[a-z]:[\\/])/i.test(value)
    && !/\p{Cc}/u.test(value)
  )
    return localPath(value)
}

// Bound a complete filename on both sides rather than linking a prefix of a
// larger path or the path component of a URL. Use inline code or explicit links
// for filenames containing punctuation that is ambiguous in prose.
export const absoluteFile =
  /(?<![^\s("'（【：，、])(?:\/(?![\\/])|[a-z]:[\\/])(?:[\p{L}\p{N}_.%\\/ ~()-]{1,4096}?\.\w{1,12}|(?:[\p{L}\p{N}_.%\\/ ~()-]{0,4096}?[\\/])?(?:README|LICENSE|Dockerfile|Makefile))(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?(?=$|[\s)"'）】，。！？、：,;!]|\.(?:\s|$))/giu
