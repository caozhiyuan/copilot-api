import { withCredentialFileLock } from "../auth/credential-store"
import { PATHS } from "../storage/paths"

export function withConfigMutation<T>(
  update: () => T | Promise<T>,
): Promise<T> {
  return withCredentialFileLock(PATHS.CONFIG_PATH, async () => update())
}
