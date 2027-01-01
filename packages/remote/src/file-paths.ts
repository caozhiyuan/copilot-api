import type { Element, Root } from "hast"
import { localPath, locationOf } from "./file-preview"

type Child = Element["children"][number]

export function filePaths(onPath?: (path: string) => void) {
  function button(path: string, children: Child[]): Element {
    onPath?.(path)
    return {
      type: "element",
      tagName: "button",
      properties: { value: path },
      children,
    }
  }

  // Transform Markdown nodes before URL filtering strips Windows drive letters.
  // Leave fenced code, external links and their contents untouched.
  function visit(parent: Pick<Root, "children">) {
    parent.children = parent.children.flatMap((node): Root["children"] => {
      if (node.type !== "element" || node.tagName === "pre") return [node]
      const citation = node.properties.dataCodexFilePath
      if (node.tagName === "span" && typeof citation === "string")
        return [button(citation, [{ type: "text", value: citation }])]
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
      visit(node)
      return [node]
    })
  }
  return visit
}
