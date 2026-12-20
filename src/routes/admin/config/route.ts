import { usesSharedConfig } from "@copilot-api/runtime/config/shared-config-context"
import { Hono } from "hono"
import { z } from "zod"

import type { ModelMappingsConfig } from "@copilot-api/core/types/admin"
import {
  getConfigSourceName,
  getModelMappings,
  setModelMappings,
} from "@copilot-api/runtime/config"
import {
  configEditorReply,
  readAppConfigDocument,
  validateAppConfigAtRevision,
  writeAppConfigDocument,
  type AppConfigSaveResult,
} from "@copilot-api/runtime/config/config-document"
import { withConfigMutation } from "@copilot-api/runtime/config/config-mutation"
import { reloadServerConfig } from "~/services/config-reload"
import { forwardError } from "~/lib/http/error"

import { readSharedForm, writeSharedForm } from "./shared-form"

export const configRoutes = new Hono()

const modelMappingsRequestSchema = z.object({
  modelMappings: z.record(
    z.string(),
    z.union([z.string(), z.array(z.string()).min(1)]),
  ),
})
const reloadRequestSchema = z.object({
  copilotAccountId: z.string().trim().min(1).optional(),
})

async function runAndReloadDocument(
  operation: () => void,
): Promise<AppConfigSaveResult> {
  await withConfigMutation(operation)
  let applied = false
  let refreshError: string | undefined
  try {
    await reloadServerConfig()
    applied = true
  } catch (error) {
    refreshError = error instanceof Error ? error.message : String(error)
  }
  return {
    ...readAppConfigDocument(),
    saved: true,
    applied,
    ...(refreshError ? { refreshError } : {}),
  }
}

configRoutes.post("/reload", async (c) => {
  let copilotAccountId: string | undefined
  if (
    c.req.header("content-type")?.includes("application/json")
    && (await c.req.text()).trim()
  ) {
    const result = reloadRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    )
    if (!result.success) {
      return c.json(
        {
          error: {
            message: "Invalid config reload request.",
            type: "invalid_request_error",
          },
        },
        400,
      )
    }
    copilotAccountId = result.data.copilotAccountId
    if (copilotAccountId && usesSharedConfig())
      return c.json(
        {
          error: {
            type: "unsupported",
            message:
              "Node-local account switching is disabled in shared config mode.",
          },
        },
        409,
      )
  }
  try {
    await reloadServerConfig(copilotAccountId)
    return c.json({
      configPath: getConfigSourceName(),
      reloaded: true,
    })
  } catch (error) {
    return await forwardError(c, error)
  }
})

configRoutes.get("/model-mappings", (c) => {
  const payload: ModelMappingsConfig = {
    configPath: getConfigSourceName(),
    modelMappings: getModelMappings(),
  }
  return c.json(payload)
})

configRoutes.post("/model-mappings", async (c) => {
  try {
    const parseResult = modelMappingsRequestSchema.safeParse(await c.req.json())
    if (!parseResult.success) {
      return c.json(
        {
          error: {
            message:
              parseResult.error.issues[0]?.message ?? "Invalid request body.",
            type: "invalid_request_error",
          },
        },
        400,
      )
    }

    const updatedModelMappings = await withConfigMutation(() =>
      setModelMappings(parseResult.data.modelMappings),
    )

    const payload: ModelMappingsConfig = {
      configPath: getConfigSourceName(),
      modelMappings: updatedModelMappings,
    }
    return c.json(payload)
  } catch (error) {
    return await forwardError(c, error)
  }
})

// The original raw-document endpoints remain unavailable in shared mode.
configRoutes.get("/editor", async (c) => {
  return c.json(
    await configEditorReply(
      usesSharedConfig() ? readSharedForm : readAppConfigDocument,
      "readFailed",
    ),
  )
})

configRoutes.get("/document", async (c) => {
  return c.json(await configEditorReply(readAppConfigDocument, "readFailed"))
})

configRoutes.on("POST", ["/document", "/editor"], async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    body = null
  }
  if (usesSharedConfig() && c.req.path.endsWith("/editor")) {
    return c.json(
      await configEditorReply(async () => {
        await withConfigMutation(() => writeSharedForm(body))
        // Shared reads use the committed PG snapshot; no file or local reload.
        return { ...readSharedForm(), saved: true, applied: true }
      }, "saveFailed"),
    )
  }
  return c.json(
    await configEditorReply(
      () => runAndReloadDocument(() => writeAppConfigDocument(body)),
      "saveFailed",
    ),
  )
})

configRoutes.post("/document/apply", async (c) => {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    body = null
  }
  const revision =
    typeof body === "object" && body !== null && "revision" in body ?
      (body as { revision?: unknown }).revision
    : undefined
  return c.json(
    await configEditorReply(
      () => runAndReloadDocument(() => validateAppConfigAtRevision(revision)),
      "applyFailed",
    ),
  )
})
