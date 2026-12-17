import { describe, expect, test } from "bun:test"

import { GITHUB_COPILOT_PROVIDER } from "@copilot-api/runtime/providers/github-copilot-provider"
import { state as runtimeState } from "@copilot-api/runtime/state"
import { PATHS as runtimePaths } from "@copilot-api/runtime/storage/paths"
import { modelsDevCatalogFixture as runtimeCatalogFixture } from "@copilot-api/runtime/testing/models-dev-catalog"

describe("@copilot-api/runtime workspace package", () => {
  test("exposes canonical runtime singletons and fixtures", () => {
    expect(runtimeState).toBeObject()
    expect(runtimePaths.APP_DIR).toBeString()
    expect(GITHUB_COPILOT_PROVIDER).toBe("github-copilot")
    expect(runtimeCatalogFixture).toBeObject()
  })
})
