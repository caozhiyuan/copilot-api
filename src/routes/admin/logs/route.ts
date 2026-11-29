import { Hono } from "hono"

import { clearGatewayLogs, getGatewayLogs } from "~/lib/logs/server-log-buffer"

export const logsAdminRoutes = new Hono()

logsAdminRoutes.get("/", (c) => {
  const sinceParam = c.req.query("since")
  const since =
    sinceParam !== undefined && /^\d+$/.test(sinceParam) ?
      Number.parseInt(sinceParam, 10)
    : 0
  return c.json(getGatewayLogs(since))
})

logsAdminRoutes.delete("/", (c) => {
  return c.json({ watermark: clearGatewayLogs() })
})
