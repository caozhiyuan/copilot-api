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

// Only match whole filenames, never part of a URL, query string or another extension.
export const bareFile =
  /(?<![^\s("'（【：，、])(?:file:\/\/\/)?(?:(?:(?:[a-z]:|~|%te?mp%|\$TMPDIR|\$CODEX_HOME)?[\\/])[\p{L}\p{N}_.%\\/ ~-]{1,4096}?\.\w{1,12}|(?:[a-z]:)?[\p{L}\p{N}_.%\\/~-]+?)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?(?=$|[\s)"'）】，。！？、：,;!]|\.(?:\s|$))/giu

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
