import { expect, test } from "bun:test"

import {
  configBinding,
  splitSettings,
} from "../src/config/postgres-config-settings"

test("only known public settings move out of the encrypted document", () => {
  const visible = {
    modelMappings: { longAlias: ["first", "second"], x: "single" },
    showSingleProviderModelSuffix: false,
    useCopilotChatImageUploads: false,
    responsesImageSoftLimit: 45,
    upstreamTransport: { headersTimeoutMs: 60_000, future: { retryMs: 200 } },
    contextManagement: { messages: true, future: false },
  }
  const hidden = {
    auth: { adminApiKey: "fixture-admin", future: "fixture-auth" },
    anthropicApiKey: "fixture-anthropic",
    providers: {
      custom: {
        apiKey: "fixture-key",
        apiKeys: ["fixture-keys"],
        baseUrl: "https://example.org/?token=fixture",
        models: { model: { extraBody: { token: "fixture-token" } } },
      },
    },
    extraPrompts: { model: "private instructions" },
    future: { secret: true },
  }
  const config = { ...visible, ...hidden }
  const { settings, secrets } = splitSettings(config)
  expect(settings).toEqual(visible)
  expect(secrets).toEqual(hidden)
})

test("preserves empty groups and defaults unexpected shapes to encrypted", () => {
  const config = {
    upstreamTransport: "invalid",
    contextManagement: null,
    modelMappings: { future: { apiKey: "fixture" } },
    responsesImageSoftLimit: { secret: true },
    listedModelMappings: ["first", { secret: true }],
    smallModels: { ["__proto__"]: { token: "fixture" } },
    alphaSearchModel: "invalid\0text",
    noEncryptedOutputModels: ["\ud800"],
    unknown: null,
  }
  expect(splitSettings(config)).toEqual({ settings: {}, secrets: config })
  const settings = { upstreamTransport: {}, contextManagement: {} }
  expect(splitSettings(settings)).toEqual({ settings, secrets: {} })
})

test("JSONB object order is immaterial but mapping priority and revision are authenticated", () => {
  const settings = {
    modelMappings: { longAlias: ["a", "b"], x: "c" },
    useMessagesApi: true,
  }
  const binding = configBinding(1, settings)
  expect(
    configBinding(1, {
      useMessagesApi: true,
      modelMappings: { x: "c", longAlias: ["a", "b"] },
    }),
  ).toBe(binding)
  expect(
    configBinding(1, {
      ...settings,
      modelMappings: { x: "c", longAlias: ["b", "a"] },
    }),
  ).not.toBe(binding)
  expect(configBinding(2, settings)).not.toBe(binding)
})
