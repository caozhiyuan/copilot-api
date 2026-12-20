import { getRawProviderConfig } from "../config"
import { sharedOAuth, usesSharedOAuth } from "./shared-oauth"

type RotatingProvider = "codex" | "xai"

export function assertLocalOAuthManagement(): void {
  if (usesSharedOAuth()) {
    throw new Error(
      "OAuth credential management is disabled in shared mode. Use the offline OAuth credential tool.",
    )
  }
}

export async function getSharedOAuthAccountId(
  provider: RotatingProvider,
  explicitId?: string,
): Promise<string | undefined> {
  const configuredId = (
    explicitId ?? getRawProviderConfig(provider)?.accountId
  )?.trim()
  if (configuredId) return configuredId
  const ids = await sharedOAuth().list(provider)
  if (ids.length > 1) {
    throw new Error(
      `Multiple shared ${provider} accounts are provisioned. Set providers.${provider}.accountId in the shared configuration.`,
    )
  }
  return ids[0]
}
