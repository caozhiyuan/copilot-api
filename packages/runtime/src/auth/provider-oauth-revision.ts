import { randomUUID } from "node:crypto"
import fs from "node:fs"

import { writeFileAtomically } from "../storage/atomic-file"
import { PATHS } from "../storage/paths"

export type OAuthConfigProvider = "github-copilot" | "codex" | "xai"

export function isOAuthConfigProvider(
  name: string,
): name is OAuthConfigProvider {
  return name === "github-copilot" || name === "codex" || name === "xai"
}

function revisionPath(provider: OAuthConfigProvider): string {
  return `${PATHS.CONFIG_PATH}.${provider}.oauth-revision`
}

export function readProviderOAuthRevision(
  provider: OAuthConfigProvider,
): string | null {
  try {
    return fs.readFileSync(revisionPath(provider), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export function assertProviderOAuthRevision(
  provider: OAuthConfigProvider,
  revision: string | null | undefined,
): void {
  if (
    revision !== undefined
    && readProviderOAuthRevision(provider) !== revision
  ) {
    throw new Error(
      "The provider was deleted during authorization. Start a new sign-in.",
    )
  }
}

// Keep the revision after deletion so re-adding the same provider never
// makes an older login current again.
export function invalidateProviderOAuthRevision(
  provider: OAuthConfigProvider,
): void {
  writeFileAtomically(revisionPath(provider), randomUUID())
}
