import { mutateSharedConfig, usesSharedConfig } from "./shared-config-context"
import { withCredentialFileLock } from "../auth/credential-store"
import { PATHS } from "../storage/paths"

export function withConfigMutation<T>(
  update: () => T | Promise<T>,
): Promise<T> {
  if (usesSharedConfig()) return mutateSharedConfig(update)
  return withCredentialFileLock(PATHS.CONFIG_PATH, async () => update())
}
