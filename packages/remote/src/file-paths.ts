import type { Element, Root } from "hast"
import {
  absoluteFile,
  parseFileReference,
  type FileReference,
} from "./file-preview"

declare module "hast" {
  interface ElementData {
    fileReference?: FileReference
  }
}

type Child = Element["children"][number]

export function filePaths(onReference?: (file: FileReference) => void) {
  function button(file: FileReference, children: Child[]): Element {
    onReference?.(file)
    return {
      type: "element",
      tagName: "button",
      properties: {},
      data: { fileReference: file },
      children,
    }
  }

  function linkText(value: string): Child[] {
    // Leave literal or unfinished directives alone without suppressing other
    // paths in the same paragraph. Native attributes cannot span lines.
    if (value.includes("codex-file-citation{"))
      return value
        .split(
          /(codex-file-citation\{(?:[^}"'\r\n]|"[^"\r\n]*"?|'[^'\r\n]*'?)*}?)/,
        )
        .flatMap((part, i): Child[] =>
          i % 2 ? [{ type: "text", value: part }] : linkText(part),
        )
    const result: Child[] = []
    let start = 0
    for (const match of value.matchAll(absoluteFile)) {
      const file = parseFileReference(match[0], "absolute")
      if (!file) continue
      if (match.index > start)
        result.push({ type: "text", value: value.slice(start, match.index) })
      result.push(button(file, [{ type: "text", value: match[0] }]))
      start = match.index + match[0].length
    }
    if (start < value.length)
      result.push({ type: "text", value: value.slice(start) })
    return result
  }

  // Transform Markdown nodes before URL filtering strips Windows drive letters.
  // Leave fenced code, external links and their contents untouched.
  function visit(parent: Pick<Root, "children">) {
    parent.children = parent.children.flatMap((node): Root["children"] => {
      if (node.type === "text") return linkText(node.value)
      if (node.type !== "element" || node.tagName === "pre") return [node]
      const citation = node.properties.dataCodexFilePath
      if (node.tagName === "span" && node.properties.dataCodexCitation) {
        const file =
          typeof citation === "string"
          && parseFileReference(citation, "citation")
        return file ?
            [button(file, [{ type: "text", value: file.value }])]
          : [node]
      }
      if (node.tagName === "a" || node.tagName === "img") {
        const { href, src, alt } = node.properties
        const file = parseFileReference(String(href ?? src), "markdown")
        if (!file || (node.tagName === "img" && file.kind !== "image"))
          return [node]
        const label =
          node.children.length ?
            node.children
          : [{ type: "text" as const, value: String(alt || file.value) }]
        return [button(file, label)]
      }
      if (node.tagName === "code") {
        const child = node.children[0]
        const file =
          child?.type === "text" && parseFileReference(child.value, "absolute")
        if (file) node.children = [button(file, node.children)]
      } else visit(node)
      return [node]
    })
  }
  return visit
}
