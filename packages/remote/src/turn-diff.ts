export type DiffSummary = {
  messageId: string
  revision: number
  files: number
  added: number
  removed: number
  live?: boolean
}

type DiffFile = {
  path: string
  added: number
  removed: number
  lines: { text: string; kind: string }[]
}

export function parseDiff(diff: string) {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let inHunk = false
  // Show invisible direction overrides literally, even in file names.
  const lines = diff
    .replace(
      /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16),
    )
    .split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  for (const line of lines) {
    const git = line.startsWith("diff --git ")
    if (!file || git) {
      file = {
        path: git ? line.slice(11).split(" b/").at(-1)! : "Patch",
        added: 0,
        removed: 0,
        lines: [],
      }
      files.push(file)
      inHunk = false
    }
    let kind = ""
    if (line.startsWith("@@ ")) {
      inHunk = true
      kind = "hunk"
    } else if (!inHunk) {
      // Omit redundant Git headers and long blob IDs on narrow screens.
      if (git || line.startsWith("index ")) continue
      if (
        (line.startsWith("--- ") || line.startsWith("+++ "))
        && line.slice(4) !== "/dev/null"
      )
        file.path = line.slice(4).replace(/^[ab]\//, "")
      if (line.startsWith("rename to ")) file.path = line.slice(10)
    } else if (line.startsWith("+")) {
      file.added++
      kind = "added"
    } else if (line.startsWith("-")) {
      file.removed++
      kind = "removed"
    }
    file.lines.push({ text: line, kind })
  }
  return files
}
