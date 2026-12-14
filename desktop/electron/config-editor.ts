import {
  configEditorReply,
  readAppConfigDocument,
  validateAppConfigAtRevision,
  writeAppConfigDocument,
} from '@copilot-api/runtime/config/config-document'
import { ConfigEditorError } from '@copilot-api/core/config-editor-errors'
import { withConfigMutation } from '@copilot-api/runtime/config/config-mutation'
import type { AppConfigSaveResult } from '../shared/types/ipc'
import type { createConfigRefresher } from './config-refresh'

const REVISION_PATTERN = /^[a-f0-9]{64}$/

export { configEditorReply, readAppConfigDocument, writeAppConfigDocument }

export function createAppConfigEditor(dependencies: {
  saveAndRefresh: ReturnType<typeof createConfigRefresher>['saveAndRefresh']
}) {
  const run = async (operation: () => void): Promise<AppConfigSaveResult> => {
    let applied = false
    let refreshError: string | undefined
    await dependencies.saveAndRefresh(() => withConfigMutation(operation), {
      ignoreRefreshFailure: true,
      onRefreshSuccess: () => {
        applied = true
      },
      onRefreshError: (error) => {
        refreshError = error.message
      },
    })
    // Reload can regenerate the admin key or persist migrated/default fields.
    // Return that final disk version so the next save uses the correct lease.
    return {
      ...readAppConfigDocument(),
      saved: true,
      applied,
      ...(refreshError ? { refreshError } : {}),
    }
  }
  return {
    read: readAppConfigDocument,
    save: (input: unknown) => run(() => writeAppConfigDocument(input)),
    apply: (input: unknown) => {
      if (typeof input !== 'string' || !REVISION_PATTERN.test(input)) {
        return Promise.reject(
          new ConfigEditorError('validation', 'Invalid config revision.'),
        )
      }
      return run(() => validateAppConfigAtRevision(input))
    },
  }
}
