import { Hono } from "hono"

import type { AdminStatusResponse } from "@copilot-api/core/types/admin"
import {
  listSharedClientKeys,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { forwardError } from "~/lib/http/error"
import { getConfig } from "@copilot-api/runtime/config"
import {
  isApiKeyActive,
  normalizeApiKeyRecords,
} from "@copilot-api/runtime/config/api-key-config"

export interface AdminStatusRouteOptions {
  port?: number
  networkExposed?: boolean
}

export function createAdminStatusRoutes(
  options: AdminStatusRouteOptions = {},
): Hono {
  const routes = new Hono()
  const port = options.port ?? 4141
  const networkExposed = options.networkExposed ?? false

  routes.get("/", async (c) => {
    try {
      const keys =
        usesSharedConfig() ?
          await listSharedClientKeys()
        : normalizeApiKeyRecords(getConfig().auth?.apiKeyConfigs)
      const activeKey = keys.find((key) => isApiKeyActive(key))

      const payload: AdminStatusResponse = {
        ok: true,
        running: true,
        port,
        networkExposed,
        auth:
          activeKey ?
            {
              enabled: true,
              headerName: "x-api-key",
              headerValue: activeKey.key,
            }
          : { enabled: false },
      }
      return c.json(payload)
    } catch (error) {
      return forwardError(c, error)
    }
  })

  return routes
}
