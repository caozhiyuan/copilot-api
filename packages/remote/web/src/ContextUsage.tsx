import type { Snapshot } from "../../src/server/codex"

const compactTokens = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})
const exactTokens = new Intl.NumberFormat("en-US")

export function ContextUsage({
  usage,
}: {
  usage: NonNullable<Snapshot["contextUsage"]>
}) {
  const { usedTokens, windowTokens } = usage
  const exact =
    windowTokens === null ?
      `Context: ${exactTokens.format(usedTokens)} tokens. Context window not reported by Codex.`
    : `Context: ${exactTokens.format(usedTokens)} of ${exactTokens.format(windowTokens)} tokens, as reported by Codex.`
  return (
    <span className="context-usage" title={exact}>
      <span aria-hidden="true">
        Context {compactTokens.format(usedTokens)}
        {windowTokens !== null && ` / ${compactTokens.format(windowTokens)}`}
      </span>
      <span className="sr-only">{exact}</span>
    </span>
  )
}
