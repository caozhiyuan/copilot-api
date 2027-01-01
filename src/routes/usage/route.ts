import { readSelectedGitHubToken } from "@copilot-api/runtime/auth/copilot-accounts"
import { usesSharedOAuth } from "@copilot-api/runtime/auth/shared-oauth"
import consola from "consola"
import { type Context, Hono } from "hono"

import { getCopilotUsage } from "@copilot-api/runtime/auth/github/get-copilot-usage"
import { getSubscriptionUsage } from "~/services/subscription-usage"

export const usageRoute = new Hono()

usageRoute.get("/:provider", (c) => subscriptionResponse(c))

export const adminUsageRoute = new Hono()
adminUsageRoute.get("/:provider/account", (c) => {
  const accountId = c.req.query("accountId")?.trim()
  if (!accountId || c.req.param("provider") === "opencode-go") {
    return c.json({ error: "Invalid subscription account" }, 400)
  }
  return subscriptionResponse(c, accountId)
})

async function subscriptionResponse(c: Context, accountId?: string) {
  const provider = c.req.param("provider")
  c.header("Cache-Control", "no-store")
  if (
    provider !== "codex"
    && provider !== "xai"
    && provider !== "github-copilot"
    && provider !== "opencode-go"
  ) {
    return c.json({ error: "Unsupported subscription provider" }, 404)
  }
  try {
    const usage = await getSubscriptionUsage(
      provider,
      c.req.raw.signal,
      accountId,
    )
    return usage ?
        c.json(usage)
      : c.json({ error: "Subscription account is not available" }, 404)
  } catch {
    return c.json({ error: "Failed to fetch subscription usage" }, 502)
  }
}

usageRoute.get("/", async (c) => {
  c.header("Cache-Control", "no-store")
  try {
    const shared = usesSharedOAuth()
    const token = shared ? await readSelectedGitHubToken() : undefined
    if (token === null) return c.json(null)
    const signal =
      shared ?
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15_000)])
      : c.req.raw.signal
    const usage = await getCopilotUsage(token, signal, shared)
    return c.json(usage)
  } catch (error) {
    consola.error("Error fetching Copilot usage:", error)
    return c.json({ error: "Failed to fetch Copilot usage" }, 502)
  }
})

adminUsageRoute.route("/", usageRoute)
