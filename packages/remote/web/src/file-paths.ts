import type { ExtraProps } from "react-markdown"
import { bareFile, localPath, locationOf } from "../../src/file-preview"

type Element = NonNullable<ExtraProps["node"]>
type Child = Element["children"][number]

function button(path: string, children: Child[]): Element {
  return {
    type: "element",
    tagName: "button",
    properties: { value: path },
    children,
  }
}

function linkText(value: string): Child[] {
  const result: Child[] = []
  let start = 0
  for (const match of value.matchAll(bareFile)) {
    const path = localPath(match[0])
    if (!path) continue
    if (match.index > start)
      result.push({ type: "text", value: value.slice(start, match.index) })
    result.push(button(path, [{ type: "text", value: match[0] }]))
    start = match.index + match[0].length
  }
  if (start < value.length)
    result.push({ type: "text", value: value.slice(start) })
  return result
}

// Transform Markdown nodes before URL filtering strips Windows drive letters.
// Leave fenced code, external links and their contents untouched.
export function filePaths() {
  function visit(parent: Pick<Element, "children">) {
    parent.children = parent.children.flatMap((node): Child[] => {
      if (node.type === "text") return linkText(node.value)
      if (node.type !== "element" || node.tagName === "pre") return [node]
      if (node.tagName === "a" || node.tagName === "img") {
        const { href, src, alt } = node.properties
        const path = localPath(String(href ?? src), true)
        if (
          !path
          || (node.tagName === "img" && locationOf(path).kind !== "image")
        )
          return [node]
        const label =
          node.children.length ?
            node.children
          : [{ type: "text" as const, value: String(alt || path) }]
        return [button(path, label)]
      }
      if (node.tagName === "code") {
        const child = node.children[0]
        const path = child?.type === "text" && localPath(child.value)
        if (path) node.children = [button(path, node.children)]
      } else visit(node)
      return [node]
    })
  }
  return visit
}
