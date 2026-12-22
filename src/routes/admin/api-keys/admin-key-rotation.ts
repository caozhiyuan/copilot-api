import { ConfigEditorError } from "@copilot-api/core/config-editor-errors"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import {
  currentSharedSnapshot,
  listSharedClientKeys,
  stageSharedConfig,
  usesSharedConfig,
} from "@copilot-api/runtime/config/shared-config-context"
import { Hono, type Context } from "hono"
import { bodyLimit } from "hono/body-limit"
import { z } from "zod"

import {
  constantTimeEqual,
  getConfiguredAdminApiKeys,
} from "~/lib/auth/request-auth"

const rotationInput = z.strictObject({
  currentKey: z.string().trim().min(1),
  newKey: z.string(),
})

function isSameOriginRotationRequest(c: Context): boolean {
  const origin = c.req.header("Origin")
  const site = c.req.header("Sec-Fetch-Site")
  if (!origin || (site !== undefined && site !== "same-origin")) return false
  const target = new URL(c.req.url)
  if (origin === target.origin) return true

  // With TLS terminated at a reverse proxy, the gateway sees HTTP. Require
  // browser same-origin metadata and the exact public authority (Host), not
  // an arbitrary forwarded host, proto, or browser Origin.
  return (
    site === "same-origin"
    && target.protocol === "http:"
    && origin === `https://${target.host}`
  )
}

export const adminKeyRotationRoutes = new Hono()

adminKeyRotationRoutes.use("/", async (c, next) => {
  if (!usesSharedConfig()) return c.notFound()
  c.header("Cache-Control", "no-store")
  await next()
})

// Bare authenticated probe: feature discovery and read-only confirmation if
// the response to a rotation was lost. Never return a key.
adminKeyRotationRoutes.get("/", (c) => c.body(null, 204))

adminKeyRotationRoutes.post(
  "/",
  async (c, next) => {
    if (!isSameOriginRotationRequest(c))
      return c.json({ error: { type: "same_origin_required" } }, 403)
    const mediaType = c.req.header("Content-Type")?.split(";")[0]?.trim()
    if (mediaType?.toLowerCase() !== "application/json")
      return c.json({ error: { type: "json_required" } }, 415)
    await next()
  },
  bodyLimit({
    maxSize: 8192,
    onError: (c) => c.json({ error: { type: "request_too_large" } }, 413),
  }),
  async (c) => {
    const parsed = rotationInput.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success)
      return c.json({ error: { type: "invalid_rotation_request" } }, 400)
    const { currentKey, newKey } = parsed.data
    if (
      newKey.length < 32
      || newKey.length > 256
      || /[^A-Za-z0-9_-]/u.test(newKey)
      || new Set(newKey).size < 12
    )
      return c.json({ error: { type: "invalid_new_admin_key" } }, 400)

    try {
      const outcome = await withConfigMutation(async () => {
        const [effectiveKey] = getConfiguredAdminApiKeys()
        if (!effectiveKey || !constantTimeEqual(currentKey, effectiveKey))
          return "incorrect_current_key"

        if (constantTimeEqual(newKey, effectiveKey))
          return "unchanged_admin_key"
        if (
          (await listSharedClientKeys()).some(({ key }) =>
            constantTimeEqual(newKey, key),
          )
        )
          return "admin_key_matches_client_key"

        // Stage against the very same PG snapshot that authenticated this
        // request. A concurrent write/rotation makes the commit fail its CAS.
        const { config } = currentSharedSnapshot()
        stageSharedConfig({
          ...config,
          auth: { ...config.auth, adminApiKey: newKey },
        })
        return "rotated"
      })

      if (outcome === "incorrect_current_key")
        return c.json({ error: { type: outcome } }, 403)
      if (outcome !== "rotated")
        return c.json({ error: { type: outcome } }, 400)
      return c.body(null, 204)
    } catch (error) {
      if (error instanceof ConfigEditorError && error.code === "conflict")
        return c.json({ error: { type: "config_conflict" } }, 409)
      // The commit may have succeeded before a connection failure. Neither
      // the attempted key nor database/validation details belong in the logs
      // or the response. A fresh, read-only auth check disambiguates this.
      return c.json({ error: { type: "rotation_unconfirmed" } }, 503)
    }
  },
)
