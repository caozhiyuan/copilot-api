import { Hono } from "hono"

import { getConfig } from "~/lib/config"
import {
  isApiKeyActive,
  normalizeApiKeyRecords,
} from "~/lib/config/api-key-config"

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

  routes.get("/", (c) => {
    const activeKey = normalizeApiKeyRecords(
      getConfig().auth?.apiKeyConfigs,
    ).find((key) => isApiKeyActive(key))

    return c.json({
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
    })
  })

  return routes
}
