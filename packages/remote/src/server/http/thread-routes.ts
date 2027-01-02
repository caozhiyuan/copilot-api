import type { Hono } from "hono"

import { RemoteActionError } from "../codex/errors"
import type { HistoryPage, HistoryView } from "../codex/types"
import type { HttpAuth } from "./auth"
import type { Controller, Environment } from "./types"
import { BadRequest, historyQuery, stringField } from "./validation"

export function registerThreadRoutes(
  app: Hono<Environment>,
  controller: Controller,
  { assertAuthorized, authorizedBody }: HttpAuth,
) {
  app.post("/api/projects/defaults", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 1)
      throw new BadRequest("Expected projectId only.")
    let defaults
    try {
      defaults = await controller.projectDefaults(
        stringField(body, "projectId", 128),
      )
    } finally {
      assertAuthorized(c)
    }
    return c.json({ model: defaults.model, effort: defaults.effort })
  })
  app.post("/api/threads", async (c) => {
    let threadId: string
    try {
      threadId = await controller.createThread(
        stringField(await authorizedBody(c), "projectId"),
      )
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(threadId))
  })
  app.post("/api/threads/select", async (c) => {
    const threadId = stringField(await authorizedBody(c), "threadId")
    try {
      await controller.selectThread(threadId)
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(threadId))
  })
  for (const action of ["archive", "remove"] as const) {
    app.post(`/api/threads/${action}`, async (c) => {
      try {
        const body = await authorizedBody(c)
        if (action === "remove" && Object.keys(body).length !== 1)
          throw new BadRequest("Expected threadId only.")
        const threadId = stringField(body, "threadId")
        if (action === "archive") await controller.archiveThread(threadId)
        else await controller.removeThread(threadId)
      } finally {
        assertAuthorized(c)
      }
      return c.json(controller.snapshot(null))
    })
  }
  app.post("/api/threads/pin", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2 || typeof body.pinned !== "boolean")
      throw new BadRequest("Expected threadId and pinned only.")
    const threadId = stringField(body, "threadId")
    try {
      await controller.pinThread(threadId, body.pinned)
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(null))
  })
  app.post("/api/history/list", async (c) => {
    const body = await authorizedBody(c)
    const { projectId, cursor } = historyQuery(body)
    let page: HistoryPage
    try {
      page = await controller.listHistory(projectId, cursor)
    } finally {
      assertAuthorized(c)
    }
    return c.json({
      entries: page.entries.map(
        ({ id, projectId, title, updatedAt, source, status }) => ({
          id,
          projectId,
          title,
          updatedAt,
          source,
          status,
        }),
      ),
      nextCursor: page.nextCursor,
    } satisfies HistoryPage)
  })
  app.post("/api/history/view", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected projectId and threadId only.")
    const projectId = stringField(body, "projectId", 128)
    const threadId = stringField(body, "threadId")
    let view: HistoryView
    try {
      view = await controller.viewHistory(projectId, threadId)
    } finally {
      assertAuthorized(c)
    }
    if (view.entry.id !== threadId || view.entry.projectId !== projectId)
      throw new RemoteActionError(
        "thread_mismatch",
        "History view scope mismatch",
      )
    const { id, title, updatedAt, source, status } = view.entry
    return c.json({
      entry: { id, projectId, title, updatedAt, source, status },
      messages: view.messages.map(({ id, role, text }) => ({ id, role, text })),
    } satisfies HistoryView)
  })
  app.post("/api/history/resume", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected projectId and threadId only.")
    const projectId = stringField(body, "projectId", 128)
    const threadId = stringField(body, "threadId")
    try {
      await controller.resumeHistory(projectId, threadId)
    } finally {
      assertAuthorized(c)
    }
    return c.json(controller.snapshot(threadId))
  })
}
