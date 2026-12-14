import path from 'node:path'

import { app, dialog, ipcMain, nativeImage, shell } from 'electron'

import {
  clientIntegrationReply,
  createClientIntegrations,
} from '../client-integrations'
import { compressVideoImage } from '../compress-video-image'
import {
  createMediaStudioClient,
  mediaFileExtension,
  saveMediaFile,
  validateMediaUrl,
} from '../media-studio'
import { readManagedApiKeys } from '../server-auth-config'
import {
  getHost,
  getPort,
  getServerBaseUrl,
  isRunning,
} from '../server-manager'
import { readSettings } from '../settings-store'
import { isApiKeyActive } from '@copilot-api/runtime/config/api-key-config'
import { buildServerBaseUrl } from '../../shared/server-url'
import type {
  ImageCreationInput,
  SaveMediaInput,
  VideoCreationInput,
} from '../../shared/types/media'

import { getServerRequestHeaders, type IpcHandlerContext } from './shared'

export function registerClientsAndMediaIpcHandlers({
  getMainWindow,
  onMainWindowClosed,
}: IpcHandlerContext): void {
  let clientIntegrations:
    ReturnType<typeof createClientIntegrations> | undefined
  const clients = () =>
    (clientIntegrations ??= createClientIntegrations({
      dataDir: path.join(app.getPath('userData'), 'client-integrations'),
      resourceDir:
        app.isPackaged ?
          path.join(process.resourcesPath, 'client-plugins')
        : path.resolve(app.getAppPath(), '..'),
      getGateway: async () => {
        const settings = await readSettings()
        const keys = readManagedApiKeys().filter((key) => isApiKeyActive(key))
        const apiKeyNames = keys.flatMap(({ key, name }) => {
          const trimmed = name?.trim()
          return trimmed ? [{ key, name: trimmed }] : []
        })
        const restrictedKeys = keys
          .filter((key) => key.allowedModels !== undefined)
          .map(({ id, key }) => ({ id, key }))
        return {
          baseUrl: buildServerBaseUrl(
            isRunning() ? getHost() : settings.host,
            isRunning() ? getPort() : settings.lastPort,
          ),
          apiKeys: keys.map((key) => key.key),
          ...(apiKeyNames.length ? { apiKeyNames } : {}),
          ...(restrictedKeys.length ? { restrictedKeys } : {}),
        }
      },
      getAdminHeaders: () => getServerRequestHeaders('admin'),
    }))

  ipcMain.handle('clients:get-state', (_event, agent: unknown) =>
    clientIntegrationReply(() => clients().getState(agent)),
  )
  ipcMain.handle(
    'clients:get-models',
    (_event, client: unknown, apiKeyId?: unknown) =>
      clientIntegrationReply(() => clients().getModels(client, apiKeyId)),
  )
  ipcMain.handle('clients:setup', (_event, input: unknown) =>
    clientIntegrationReply(() => clients().setup(input)),
  )
  ipcMain.handle(
    'clients:restore',
    (_event, client: unknown, revision: unknown) =>
      clientIntegrationReply(() => clients().restore(client, revision)),
  )
  ipcMain.handle('clients:open-config', (_event, client: unknown) =>
    clientIntegrationReply(async () => {
      const error = await shell.openPath(clients().openPath(client))
      if (error) throw new Error('operationFailed')
    }),
  )

  const mediaClient = createMediaStudioClient({
    getBaseUrl: () => {
      if (!isRunning())
        throw new Error('Start the server before creating media')
      return getServerBaseUrl()
    },
    getHeaders: () => getServerRequestHeaders(),
  })
  onMainWindowClosed(() => mediaClient.cancelAll())

  ipcMain.handle(
    'media:create-images',
    (_event, id: string, input: ImageCreationInput) =>
      mediaClient.createImages(id, input),
  )
  ipcMain.handle(
    'media:create-video',
    (_event, id: string, input: VideoCreationInput) =>
      mediaClient.createVideo(
        id,
        input.image ?
          {
            ...input,
            image: compressVideoImage(input.image, (bytes) =>
              nativeImage.createFromBuffer(Buffer.from(bytes)),
            ),
          }
        : input,
      ),
  )
  ipcMain.handle('media:get-video', (_event, id: string, requestId: string) =>
    mediaClient.getVideo(id, requestId),
  )
  ipcMain.handle('media:cancel', (_event, id: string) => mediaClient.cancel(id))
  ipcMain.handle('media:save', async (_event, input: SaveMediaInput) => {
    validateMediaUrl(input.url, input.kind)
    const extension = mediaFileExtension(input)
    const dialogOptions = {
      defaultPath: `copilot-${Date.now()}.${extension}`,
      filters: [
        {
          name: input.kind === 'video' ? 'Video' : 'Image',
          extensions:
            input.kind === 'video' ?
              ['mp4']
            : ['png', 'jpg', 'jpeg', 'webp', 'gif'],
        },
      ],
    }
    const win = getMainWindow()
    const result = await (win ?
      dialog.showSaveDialog(win, dialogOptions)
    : dialog.showSaveDialog(dialogOptions))
    if (result.canceled || !result.filePath) return false
    await saveMediaFile(input, result.filePath)
    return true
  })
}
