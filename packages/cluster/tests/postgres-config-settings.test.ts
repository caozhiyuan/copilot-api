import { expect, test } from "bun:test"

import {
  configBinding,
  mergeSettings,
  splitSettings,
} from "../src/config/postgres-config-settings"

test("only known public settings move out of the encrypted document", () => {
  const visible = {
    modelMappings: { longAlias: ["first", "second"], x: "single" },
    useCopilotChatImageUploads: false,
    responsesImageSoftLimit: 45,
    upstreamTransport: { headersTimeoutMs: 60_000 },
    contextManagement: { messages: true },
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
    upstreamTransport: { future: { password: "fixture-password" } },
    contextManagement: { token: "fixture-context" },
  }
  const config = {
    ...visible,
    ...hidden,
    upstreamTransport: {
      ...visible.upstreamTransport,
      ...hidden.upstreamTransport,
    },
    contextManagement: {
      ...visible.contextManagement,
      ...hidden.contextManagement,
    },
  }
  const { settings, secrets } = splitSettings(config)
  expect(settings).toEqual(visible)
  expect(secrets).toEqual(hidden)
  expect(mergeSettings(settings, secrets)).toEqual(config)
})

test("preserves empty groups and defaults unexpected shapes to encrypted", () => {
  const config = {
    upstreamTransport: {},
    contextManagement: { future: true },
    modelMappings: { future: { apiKey: "fixture" } },
    responsesImageSoftLimit: { secret: true },
    listedModelMappings: ["first", { secret: true }],
    smallModels: { ["__proto__"]: { token: "fixture" } },
    alphaSearchModel: "invalid\0text",
    noEncryptedOutputModels: ["\ud800"],
    unknown: null,
  }
  expect(splitSettings(config)).toEqual({ settings: {}, secrets: config })
  const settings = { upstreamTransport: { headersTimeoutMs: 1000 } }
  expect(splitSettings(settings)).toEqual({ settings, secrets: {} })
  expect(mergeSettings(settings, {})).toEqual(settings)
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
