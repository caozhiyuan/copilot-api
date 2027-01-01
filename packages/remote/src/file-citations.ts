import type { Processor } from "unified"
import type { State, Tokenizer } from "micromark-util-types"
import { localPath, previewKind } from "./file-preview"

declare module "micromark-util-types" {
  interface TokenTypeMap {
    codexFileCitation: "codexFileCitation"
  }
  interface Token {
    codexFilePath?: string
  }
}

// Parse literal attribute values first (Windows backslashes are meaningful).
// Codex also accepts a backslash before the matching quote as a fallback.
function attributes(input: string, escaped: boolean) {
  const attribute =
    escaped ?
      /[ \t]*([\w-]+)[ \t]*=[ \t]*(?:"((?:\\"|\\(?!")|[^"\\\r\n])*)"|'((?:\\'|\\(?!')|[^'\\\r\n])*)'|([^"' \t}\r\n][^ \t}\r\n]*))/y
    : /[ \t]*([\w-]+)[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^"' \t}\r\n][^ \t}\r\n]*))/y
  const end = /[ \t]*}/y
  const keys = new Set<string>()
  let path: string | undefined
  for (;;) {
    end.lastIndex = attribute.lastIndex
    if (end.test(input)) return { length: end.lastIndex, path }
    const match = attribute.exec(input)
    if (!match || keys.has(match[1])) return
    const [, key, double, single, bare] = match
    keys.add(key)
    if (key === "path")
      path =
        escaped ?
          (double?.replaceAll('\\"', '"')
          ?? single?.replaceAll("\\'", "'")
          ?? bare)
        : (double ?? single ?? bare)
  }
}

export function fileCitations(this: Processor, source: string) {
  if (!source.includes("codex-file-citation{")) return
  const tokenize: Tokenizer = function (effects, ok, nok) {
    return (code) => {
      const start = this.now().offset
      if (source[start - 1] === ":") return nok(code)
      const head = /:{1,3}([a-zA-Z][\w-]*)\{/y
      head.lastIndex = start
      const marker = head.exec(source)
      if (!marker) return nok(code)
      // Bound malformed and partial streaming candidates; the preview API's
      // path budget is 4096, leaving room for normal citation metadata.
      const input = source.slice(head.lastIndex, head.lastIndex + 8192)
      const attrs = attributes(input, false) ?? attributes(input, true)
      if (!attrs) return nok(code)
      const end = head.lastIndex + attrs.length
      const citation = marker[1] === "codex-file-citation"
      // A citation inside another directive's attributes is literal text.
      if (
        !citation
        && !input.slice(0, attrs.length).includes("codex-file-citation{")
      )
        return nok(code)
      const token = effects.enter("codexFileCitation")
      if (citation && attrs.path) {
        // Unlike a Markdown destination, the path is not URL-decoded and
        // #L42 / :42 are not source locations in a native citation.
        const literal = attrs.path.replace(/^file:\/\/\//i, "/")
        if (previewKind(literal)) token.codexFilePath = localPath(literal)
      }
      const consume: State = (next) => {
        if (this.now().offset === end) {
          effects.exit("codexFileCitation")
          return ok(next)
        }
        if (next === null) return nok(next)
        effects.consume(next)
        return consume
      }
      return consume(code)
    }
  }
  const data = this.data()
  ;(data.micromarkExtensions ??= []).push({ text: { 58: { tokenize } } })
  ;(data.fromMarkdownExtensions ??= []).push({
    enter: {
      codexFileCitation(token) {
        this.enter(
          {
            type: "emphasis",
            data: {
              hName: "span",
              hProperties: {
                dataCodexCitation: true,
                dataCodexFilePath: token.codexFilePath,
              },
            },
            children: [{ type: "text", value: this.sliceSerialize(token) }],
          },
          token,
        )
      },
    },
    exit: {
      codexFileCitation(token) {
        this.exit(token)
      },
    },
  })
}
