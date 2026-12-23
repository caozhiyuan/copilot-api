import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { invalidateConfigCache } from '@copilot-api/runtime/config/config-store'
import { PATHS, reconfigurePaths } from '@copilot-api/runtime/storage/paths'
import {
  parseApiKeyQuotaUsage,
  readManagedApiKeyOptions,
  readManagedApiKeys,
  readServerKeysConfig,
  writeServerKeysConfig,
} from '../electron/server-auth-config'
import type { GatewayApiKeyConfig } from '../shared/types/ipc'

interface ConfigFileShape {
  exchangeRates?: Record<string, number>
  auth?: {
    apiKeys?: string[]
    apiKeyConfigs?: GatewayApiKeyConfig[]
    adminApiKey?: string
    isolateApiKeyUsage?: boolean
  }
  providers?: Record<string, unknown>
  modelMappings?: Record<string, string>
}

const originalPaths = { ...PATHS }

function useTempHome(homeDir: string): void {
  reconfigurePaths({ homeDir, oauthApp: '', enterpriseUrl: '' })
  invalidateConfigCache()
}

async function writeConfig(
  homeDir: string,
  config: ConfigFileShape,
): Promise<string> {
  const configPath = path.join(homeDir, 'config.json')
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf8')
  invalidateConfigCache()
  return configPath
}

afterEach(() => {
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
})

describe('desktop server-auth-config', () => {
  test('validates quota usage returned by the gateway', () => {
    const usage = [
      {
        id: 'daily',
        usedAmount: 1.5,
        remainingAmount: 0,
        resetsAt: 12345,
        rateLimit: {
          requestsInWindow: 2,
          tokensInWindow: 500,
          activeRequests: 1,
          remainingRequests: 8,
          remainingTokens: 500,
          remainingConcurrency: 1,
          requestsResetAt: 20000,
          tokensResetAt: 20000,
        },
      },
      { id: 'unlimited', usedAmount: 0, remainingAmount: null, resetsAt: null },
    ]
    expect(parseApiKeyQuotaUsage(usage)).toEqual(usage)
    expect(() => parseApiKeyQuotaUsage({ usage })).toThrow(
      'Failed to load API key quotas',
    )
    expect(() =>
      parseApiKeyQuotaUsage([{ ...usage[0], remainingAmount: '0' }]),
    ).toThrow('Failed to load API key quotas')
    expect(() =>
      parseApiKeyQuotaUsage([
        {
          ...usage[0],
          rateLimit: { ...usage[0].rateLimit, activeRequests: '1' },
        },
      ]),
    ).toThrow('Failed to load API key quotas')
  })

  test('uses active managed keys for Desktop requests and keeps inactive keys editable', async () => {
    const homeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'copilot-api-server-auth-'),
    )
    try {
      useTempHome(homeDir)
      await writeConfig(homeDir, {
        auth: {
          apiKeys: ['retired-key'],
          apiKeyConfigs: [
            { id: 'disabled', key: 'key-off', enabled: false },
            {
              id: 'expired',
              key: 'key-expired',
              expiresAt: '2000-01-01T00:00:00Z',
            },
            { id: 'active', key: 'rotated-key' },
          ],
        },
      })
      expect((await readServerKeysConfig()).apiKeys).toEqual(['rotated-key'])
      expect(readManagedApiKeyOptions({ activeOnly: true })).toEqual({
        items: [{ id: 'active' }],
        hasMore: false,
      })
      expect(readManagedApiKeyOptions({ after: 'active', limit: 1 })).toEqual({
        items: [{ id: 'disabled' }],
        hasMore: true,
      })
      expect(() => readManagedApiKeyOptions({ limit: 101 })).toThrow()
      expect(readManagedApiKeys().map((key) => key.id)).toEqual([
        'disabled',
        'expired',
        'active',
      ])
    } finally {
      await fs.rm(homeDir, { force: true, recursive: true })
    }
  })

  test('reads and normalizes stored API keys and admin key', async () => {
    const homeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'copilot-api-server-auth-'),
    )
    try {
      useTempHome(homeDir)
      await writeConfig(homeDir, {
        auth: {
          apiKeys: [' key-1 ', 'key-2'],
          adminApiKey: ' admin-key ',
        },
      })
      expect(await readServerKeysConfig()).toEqual({
        apiKeys: ['key-1', 'key-2'],
        adminApiKey: 'admin-key',
      })
    } finally {
      await fs.rm(homeDir, { force: true, recursive: true })
    }
  })

  test('writes normalized keys and preserves other config fields', async () => {
    const homeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'copilot-api-server-auth-'),
    )
    try {
      useTempHome(homeDir)
      const configPath = await writeConfig(homeDir, {
        auth: {
          apiKeys: ['old-key'],
          adminApiKey: 'old-admin',
        },
        providers: { example: { apiKey: 'provider-key' } },
        modelMappings: { old: 'new' },
      })
      const saved = writeServerKeysConfig({
        apiKeys: [' key-1 ', 'key-1', ' key-2 '],
        adminApiKey: ' admin-key ',
      })
      const raw = JSON.parse(
        await fs.readFile(configPath, 'utf8'),
      ) as ConfigFileShape
      expect(saved).toEqual({
        apiKeys: ['key-1', 'key-2'],
        adminApiKey: 'admin-key',
      })
      expect(raw.auth?.apiKeyConfigs?.map((key) => key.key)).toEqual([
        'key-1',
        'key-2',
      ])
      expect(raw.auth?.adminApiKey).toBe('admin-key')
      expect(raw.providers).toEqual({
        example: { apiKey: 'provider-key' },
      })
      expect(raw.modelMappings).toEqual({ old: 'new' })
    } finally {
      await fs.rm(homeDir, { force: true, recursive: true })
    }
  })

  test.each([
    [
      'partial usage isolation update',
      { isolateApiKeyUsage: true },
      {
        apiKeys: ['key-1'],
        adminApiKey: 'old-admin',
        isolateApiKeyUsage: true,
      },
    ],
    [
      'partial usage isolation disable',
      { isolateApiKeyUsage: false },
      {
        apiKeys: ['key-1'],
        adminApiKey: 'old-admin',
        isolateApiKeyUsage: false,
      },
    ],
    [
      'partial API keys update',
      { apiKeys: [' new-key '] },
      { apiKeys: ['new-key'], adminApiKey: 'old-admin' },
    ],
    [
      'partial admin key update',
      { adminApiKey: ' new-admin ' },
      { apiKeys: ['key-1'], adminApiKey: 'new-admin' },
    ],
    [
      'partial admin key removal',
      { adminApiKey: '' },
      { apiKeys: ['key-1'], adminApiKey: '' },
    ],
    [
      'full admin key removal',
      { apiKeys: ['key-1'], adminApiKey: '' },
      { apiKeys: ['key-1'], adminApiKey: '' },
    ],
  ] satisfies Array<
    [
      string,
      ConfigFileShape['auth'],
      { apiKeys: string[]; adminApiKey: string; isolateApiKeyUsage?: boolean },
    ]
  >)(
    '%s preserves unrelated auth fields on disk',
    async (_scenario, update, expected) => {
      const homeDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'copilot-api-server-auth-'),
      )
      try {
        useTempHome(homeDir)
        const configPath = await writeConfig(homeDir, {
          auth: { apiKeys: ['key-1'], adminApiKey: 'old-admin' },
        })
        const saved = writeServerKeysConfig(update ?? {})
        const raw = JSON.parse(
          await fs.readFile(configPath, 'utf8'),
        ) as ConfigFileShape
        expect(saved).toEqual(expected)
        expect(raw.auth?.apiKeyConfigs?.map((key) => key.key)).toEqual(
          expected.apiKeys,
        )
        expect(raw.auth?.adminApiKey).toBe(expected.adminApiKey || undefined)
        expect(raw.auth?.apiKeys).toEqual(['key-1'])
        expect(raw.auth?.isolateApiKeyUsage).toBe(
          'isolateApiKeyUsage' in expected ?
            expected.isolateApiKeyUsage
          : undefined,
        )
      } finally {
        await fs.rm(homeDir, { force: true, recursive: true })
      }
    },
  )

  test('reads empty config when the file is missing and writes create it', async () => {
    const homeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'copilot-api-server-auth-'),
    )
    try {
      useTempHome(homeDir)
      const configPath = path.join(homeDir, 'config.json')
      const before = await readServerKeysConfig()
      const saved = writeServerKeysConfig({
        apiKeys: ['key-1'],
        adminApiKey: '',
      })
      const raw = JSON.parse(
        await fs.readFile(configPath, 'utf8'),
      ) as ConfigFileShape
      expect(before).toEqual({ apiKeys: [], adminApiKey: '' })
      expect(saved).toEqual({ apiKeys: ['key-1'], adminApiKey: '' })
      expect(raw.auth?.apiKeyConfigs?.map((key) => key.key)).toEqual(['key-1'])
    } finally {
      await fs.rm(homeDir, { force: true, recursive: true })
    }
  })

  test('reads isolation, preserves it during other auth changes and rejects invalid switches', async () => {
    const homeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'copilot-api-server-auth-'),
    )
    try {
      useTempHome(homeDir)
      await writeConfig(homeDir, {
        auth: {
          apiKeys: ['key-1'],
          adminApiKey: 'admin',
          isolateApiKeyUsage: true,
        },
      })
      expect((await readServerKeysConfig()).isolateApiKeyUsage).toBe(true)
      writeServerKeysConfig({ adminApiKey: 'rotated' })
      expect(await readServerKeysConfig()).toEqual({
        apiKeys: ['key-1'],
        adminApiKey: 'rotated',
        isolateApiKeyUsage: true,
      })
      writeServerKeysConfig({ isolateApiKeyUsage: false })
      expect((await readServerKeysConfig()).isolateApiKeyUsage).toBe(false)
      expect(() => {
        Reflect.apply(writeServerKeysConfig, undefined, [
          { isolateApiKeyUsage: 'true' },
        ])
      }).toThrow('Usage isolation must be a boolean')
    } finally {
      await fs.rm(homeDir, { force: true, recursive: true })
    }
  })

  test('reads, updates, clears, and validates exchangeRates alongside quota currency', async () => {
    const homeDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'copilot-api-server-auth-'),
    )
    try {
      useTempHome(homeDir)
      await writeConfig(homeDir, {
        exchangeRates: { CNY: 7.2, GBP: 0.79 },
        auth: {
          apiKeyConfigs: [
            {
              id: 'gbp-key',
              key: 'key-1',
              quota: { period: 'month', amount: 50, currency: 'GBP' },
            },
          ],
          adminApiKey: 'admin',
        },
      })
      expect((await readServerKeysConfig()).exchangeRates).toEqual({
        CNY: 7.2,
        GBP: 0.79,
      })
      expect(
        parseApiKeyQuotaUsage([
          {
            id: 'k1',
            currency: 'GBP',
            usedAmount: 14.4,
            remainingAmount: 85.6,
            resetsAt: null,
          },
        ]),
      ).toEqual([
        {
          id: 'k1',
          currency: 'GBP',
          usedAmount: 14.4,
          remainingAmount: 85.6,
          resetsAt: null,
        },
      ])

      const updated = writeServerKeysConfig({
        exchangeRates: { CNY: 7.35, GBP: 0.8 },
      })
      expect(updated.exchangeRates).toEqual({ CNY: 7.35, GBP: 0.8 })

      // Removing GBP while referenced by a key quota fails.
      expect(() => writeServerKeysConfig({ exchangeRates: null })).toThrow(
        "Cannot remove currency 'GBP'",
      )

      // Removing the referencing key lets us clear exchangeRates.
      writeServerKeysConfig({ apiKeys: [] })
      const cleared = writeServerKeysConfig({ exchangeRates: null })
      expect(cleared.exchangeRates).toBeUndefined()

      expect(() =>
        writeServerKeysConfig({ exchangeRates: { CNY: 0 } }),
      ).toThrow('between 0.01 and 100000')
      expect(() =>
        writeServerKeysConfig({ exchangeRates: { USD: 1 } }),
      ).toThrow("Invalid currency 'USD'")
      expect(() =>
        writeServerKeysConfig({ exchangeRates: { JPY: 100_001 } }),
      ).toThrow('between 0.01 and 100000')
    } finally {
      await fs.rm(homeDir, { force: true, recursive: true })
    }
  })
})
