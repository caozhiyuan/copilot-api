import type { Processor } from "unified"
import type { State, Tokenizer } from "micromark-util-types"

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

// Both token types consume a literal span up to a source offset.
function consumeUntil(
  type: "data" | "codexFileCitation",
  match: (start: number) => { end: number; path?: string } | undefined,
): Tokenizer {
  return function (effects, ok, nok) {
    return (code) => {
      const span = match(this.now().offset)
      if (!span) return nok(code)
      const token = effects.enter(type)
      if (span.path) token.codexFilePath = span.path
      const consume: State = (next) => {
        if (this.now().offset === span.end) {
          effects.exit(type)
          return ok(next)
        }
        if (next === null) return nok(next)
        effects.consume(next)
        return consume
      }
      return consume(code)
    }
  }
}

export function fileCitations(this: Processor, markdown: string) {
  // Micromark discards the leading BOM before counting token offsets.
  const source = markdown.replace(/^\uFEFF/, "")
  if (!source.includes("codex-file-citation{") && !/[a-z]:[\\/]/i.test(source))
    return
  // Only protect the prefix through the last escaped punctuation. Markdown
  // formatting around the path (e.g. **C:\work\(new)\a.txt**) is still parsed.
  const drivePath =
    /(?<![a-z0-9])[a-z]:(?=[\\/])[\p{L}\p{N}_.%\\/ ~()-]{0,4092}\\[()._~%\\-]/iuy
  const windowsPath = consumeUntil("data", (start) => {
    if (!start) return
    drivePath.lastIndex = start - 1
    if (drivePath.test(source)) return { end: drivePath.lastIndex }
  })
  const tokenize = consumeUntil("codexFileCitation", (start) => {
    if (source[start - 1] === ":") return
    const head = /:{1,3}([a-zA-Z][\w-]*)\{/y
    head.lastIndex = start
    const marker = head.exec(source)
    if (!marker) return
    // Bound malformed and partial streaming candidates; the preview API's
    // path budget is 4096, leaving room for normal citation metadata.
    const input = source.slice(head.lastIndex, head.lastIndex + 8192)
    const attrs = attributes(input, false) ?? attributes(input, true)
    if (!attrs) return
    const end = head.lastIndex + attrs.length
    const citation = marker[1] === "codex-file-citation"
    // A citation inside another directive's attributes is literal text.
    if (
      !citation
      && !input.slice(0, attrs.length).includes("codex-file-citation{")
    )
      return
    return { end, path: citation ? attrs.path : undefined }
  })
  const data = this.data()
  ;(data.micromarkExtensions ??= []).push({
    text: { 58: [{ tokenize: windowsPath }, { tokenize }] },
    // Link and image destinations use the string tokenizer.
    string: { 58: { tokenize: windowsPath } },
  })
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
