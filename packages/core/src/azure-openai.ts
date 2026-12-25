export const AZURE_OPENAI_EXAMPLE =
  "https://<resource-name>.openai.azure.com/openai"
export const AZURE_OPENAI_TYPES = [
  "openai-responses",
  "openai-compatible",
  "anthropic",
] as const

// Never send the gateway's Azure identity to a catalog-provided or arbitrary host.
export function normalizeAzureEndpoint(
  input: string,
  messages = false,
): string | undefined {
  const match =
    /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.(openai\.azure\.com|services\.ai\.azure\.com)(?::443)?(?:\/(?:openai|anthropic)(?:\/v1)?)?\/?$/iu.exec(
      input.trim(),
    )
  if (!match) return undefined
  const resource = match[1].toLowerCase()
  return messages ?
      `https://${resource}.services.ai.azure.com/anthropic/v1`
    : `https://${resource}.${match[2].toLowerCase()}/openai/v1`
}
