import { Hono } from "hono"

import type { ClearLogsResponse } from "@copilot-api/core/types/admin"
import {
  clearGatewayLogs,
  GATEWAY_INSTANCE_HEADER,
  getGatewayLogInstanceId,
  getGatewayLogs,
} from "~/lib/logs/server-log-buffer"

export const logsAdminRoutes = new Hono()

logsAdminRoutes.get("/", (c) => {
  const sinceParam = c.req.query("since")
  const since =
    sinceParam !== undefined && /^\d+$/.test(sinceParam) ?
      Number.parseInt(sinceParam, 10)
    : 0
  c.header(GATEWAY_INSTANCE_HEADER, getGatewayLogInstanceId())
  return c.json(getGatewayLogs(since))
})

logsAdminRoutes.delete("/", (c) => {
  c.header(GATEWAY_INSTANCE_HEADER, getGatewayLogInstanceId())
  const payload: ClearLogsResponse = { watermark: clearGatewayLogs() }
  return c.json(payload)
})
