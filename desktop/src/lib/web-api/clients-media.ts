import type { AdminClientModelOption } from '@copilot-api/core/types/admin'
import type { ClientIntegrationReply } from '../../../shared/types/ipc'
import type { SaveMediaInput } from '../../../shared/types/media'
import { adminJson } from './client'
import { unsupportedInWeb } from './settings'

export function clientModelPath(client: 'claude' | 'codex', apiKeyId?: string) {
  const params = new URLSearchParams({ client })
  if (client === 'codex') params.set('client_version', '0.166.0')
  if (apiKeyId?.trim()) params.set('apiKeyId', apiKeyId.trim())
  return `/clients/models?${params.toString()}`
}

export function createWebClientsAndMediaAPI() {
  return {
    getClientIntegrations: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),
    getClientModels: async (
      client: 'claude' | 'codex',
      apiKeyId?: string,
    ): Promise<ClientIntegrationReply<AdminClientModelOption[]>> => {
      try {
        const data = await adminJson<AdminClientModelOption[]>(
          `/admin${clientModelPath(client, apiKeyId)}`,
        )
        return { data }
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : 'modelsFailed',
        }
      }
    },
    setupClient: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),
    restoreClient: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),
    openClientConfig: () =>
      Promise.resolve({
        error: 'Client integrations require the desktop app.',
      }),

    createImages: () => unsupportedInWeb('Media Studio'),
    createVideo: () => unsupportedInWeb('Media Studio'),
    getVideo: () => unsupportedInWeb('Media Studio'),
    cancelMediaRequest: () => Promise.resolve(),
    saveMedia: (input: SaveMediaInput) => {
      if (!input.url) return Promise.resolve(false)
      const link = document.createElement('a')
      link.href = input.url
      link.download = input.kind === 'video' ? 'video.mp4' : 'image.png'
      document.body.append(link)
      link.click()
      link.remove()
      return Promise.resolve(true)
    },
  }
}
