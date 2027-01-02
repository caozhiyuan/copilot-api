import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { Hono } from "hono"

import { goalPlanHint } from "../../composer"
import { pwaIcons, versionedAssetType } from "../../pwa-static"
import { RemoteActionError } from "../codex/errors"
import { registerActionRoutes } from "./action-routes"
import { InvalidSession, registerAuth } from "./auth"
import { registerOriginGuard } from "./origin"
import { registerStateEvents } from "./state-events"
import { registerSubagentEvents } from "./subagent-events"
import { registerThreadRoutes } from "./thread-routes"
import type { AppOptions, Environment } from "./types"
import { BadRequest, viewThread } from "./validation"

export { hashPassword } from "./auth"
export { maxMessageBytes } from "./validation"

// Only trusted, typed controller errors can select a fixed user-facing message.
// Never forward Codex's raw RPC errors, exception messages, paths, or logs.
const actionMessages: Record<RemoteActionError["code"], string> = {
  busy: "A Codex operation is in progress. Wait for it to finish or stop the active turn.",
  disconnected:
    "The Codex connection is unavailable. Restart Remote and try again.",
  unknown_thread:
    "This conversation is no longer available to Remote. Refresh the recent conversations.",
  unknown_project:
    "This project is no longer available to Remote. Check the local project registration.",
  project_changed:
    "The registered project has changed or is no longer accessible. Check it on the host.",
  thread_mismatch:
    "The conversation does not match its registered project. Check the project registration on the host.",
  thread_not_idle:
    "This conversation is still active. Wait for it to finish before switching or archiving.",
  thread_missing:
    "Codex no longer has this conversation. Archive the stale entry or start a new conversation.",
  history_expired:
    "This history listing expired. Refresh the list and try again.",
  unsupported_options:
    "The selected model does not support these settings. Check the model, images and Fast mode.",
  goal_plan_mode: goalPlanHint,
  goal_unavailable:
    "This Codex installation does not support goals or has them disabled.",
  goal_changed:
    "The goal has changed. Check its current status before trying again.",
  skill_unavailable:
    "This Codex skill is unavailable. Open the skill picker and choose an available skill again.",
  dispatch_unknown:
    "Delivery could not be confirmed. Check the conversation before sending again.",
  stale_turn:
    "The active turn changed or finished. Check the conversation before sending again.",
  history_too_large:
    "The latest history is too large to display. Open it in Codex or select another conversation.",
  draft_start_rejected:
    "Codex dropped the new conversation before its first message. Your draft is still available; try sending it again.",
  codex_rejected:
    "Codex rejected the operation. Check the active conversation and try again.",
  resume_rejected:
    "Codex could not resume the saved conversation. Restart Remote and try selecting it again.",
  read_rejected:
    "Codex could not read the conversation. Restart Remote and try again, or start a new conversation.",
  index_failed:
    "Remote could not save or read its conversation list. Check the Remote data directory on the host.",
}

export function createApp(options: AppOptions) {
  const { controller, webDir } = options
  const app = new Hono<Environment>()
  registerOriginGuard(app, options)
  const auth = registerAuth(app, options)

  app.get("/api/state", (c) =>
    c.json(controller.snapshot(viewThread(new URL(c.req.url).searchParams))),
  )
  const notify = registerStateEvents(app, controller, auth)
  registerThreadRoutes(app, controller, auth)
  registerSubagentEvents(app, controller, auth)
  registerActionRoutes(app, controller, auth)

  app.get("/", async (c) => {
    try {
      return c.html(await readFile(join(webDir, "index.html"), "utf8"))
    } catch {
      return c.text("Remote UI is not built.", 503)
    }
  })
  for (const [path, contentType] of Object.entries({
    "/manifest.webmanifest": "application/manifest+json; charset=utf-8",
    "/sw.js": "text/javascript; charset=utf-8",
    ...pwaIcons,
  })) {
    app.get(path, async (c) => {
      try {
        const content = await readFile(join(webDir, path.slice(1)))
        return c.body(new Uint8Array(content), 200, {
          "Content-Type": contentType,
          ...(path in pwaIcons && { "X-Remote-Public-Asset": "1" }),
        })
      } catch {
        return c.notFound()
      }
    })
  }
  app.get("/assets/:file", async (c) => {
    const name = c.req.param("file")
    if (!/^[\w-]+\.(?:js|css)$/.test(name)) return c.notFound()
    try {
      const content = await readFile(join(webDir, "assets", name))
      return c.body(new Uint8Array(content), 200, {
        ...(versionedAssetType("/assets/" + name) && {
          "X-Remote-Public-Asset": "1",
        }),
        "Content-Type":
          name.endsWith(".js") ?
            "text/javascript; charset=utf-8"
          : "text/css; charset=utf-8",
      })
    } catch {
      return c.notFound()
    }
  })

  app.onError((error, c) => {
    if (error instanceof BadRequest)
      return c.json({ error: error.message }, 400)
    if (error instanceof InvalidSession)
      return c.json({ error: "Sign in required." }, 401)
    if (error instanceof RemoteActionError)
      return c.json(
        { error: actionMessages[error.code], code: error.code },
        409,
      )
    return c.json(
      {
        error:
          c.req.path === "/api/threads/select" ?
            "Could not open this conversation. Refresh the list and try again. If the problem persists, restart Remote."
          : "Operation failed. Check the current state and try again.",
      },
      409,
    )
  })

  return {
    app,
    notify,
    close: () => auth.close(),
  }
}
