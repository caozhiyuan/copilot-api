import { describe, expect, test } from "bun:test"

import {
  CLAUDE_ENV_DEFAULTS,
  CODEX_ENABLED_REASONING_EFFORTS,
  CODEX_STATIC_DEFAULTS,
} from "@copilot-api/core/client-presets"
import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import { isValidCostAmount } from "@copilot-api/core/currency"
import { getDefaultImageModel } from "@copilot-api/core/image-models"
import {
  isWildcardHostname,
  normalizeHostnameBase,
} from "@copilot-api/core/server-host"
import * as coreXaiImages from "@copilot-api/core/xai-images"

describe("@copilot-api/core workspace package", () => {
  test("exposes shared client presets and browser-safe helpers", () => {
    expect(CLAUDE_ENV_DEFAULTS.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("400000")
    expect(CLAUDE_ENV_DEFAULTS.MCP_CONNECT_TIMEOUT_MS).toBe("20000")
    expect(CODEX_ENABLED_REASONING_EFFORTS).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "ultra",
      "max",
    ])
    expect(CODEX_STATIC_DEFAULTS.modelContextWindow).toBe(400000)
    expect(CODEX_STATIC_DEFAULTS.analyticsEnabled).toBe(false)

    expect(new ConfigEditorError("validation", "bad value").code).toBe(
      "validation",
    )
    expect(isValidCostAmount(12.5)).toBe(true)
    expect(getDefaultImageModel("codex")).toBe("gpt-image-2")
    expect(isWildcardHostname("[::]")).toBe(true)
    expect(normalizeHostnameBase("[::1]")).toBe("::1")
    expect(
      coreXaiImages.translateXaiImageGeneration(
        { prompt: "a cat" },
        "grok-imagine-image",
      ),
    ).toMatchObject({
      model: "grok-imagine-image",
      prompt: "a cat",
    })
  })
})
