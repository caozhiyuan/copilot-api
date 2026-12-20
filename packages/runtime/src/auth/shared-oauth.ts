import type { OAuthBackend } from "./shared-oauth-store"
export type {
  SharedCredential,
  SharedProvider,
  SharedGitHubCredential,
} from "./shared-oauth-document"

let backend: OAuthBackend | undefined

export const usesSharedOAuth = () => {
  const flag = process.env.COPILOT_API_SHARED_OAUTH
  if (flag !== undefined && flag !== "0" && flag !== "1")
    throw new Error("COPILOT_API_SHARED_OAUTH must be 0 or 1.")
  return flag === "1"
}

export function sharedOAuth(): OAuthBackend {
  if (!backend) throw new Error("Shared OAuth backend is not initialized.")
  return backend
}

export async function startSharedOAuth(): Promise<void> {
  const { openOAuthBackend } = await import("./shared-oauth-store")
  const next = openOAuthBackend()
  try {
    await next.check()
    next.subscribe()
    backend = next
  } catch (error) {
    await next.close()
    throw error
  }
}

export async function stopSharedOAuth(): Promise<void> {
  const current = backend
  backend = undefined
  await current?.close()
}
