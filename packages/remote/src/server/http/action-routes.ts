import type { Context, Hono } from "hono"

import { maxGoalChars, type RemoteSkill } from "../../composer"
import type { SubagentDetail } from "../codex/types"
import type { HttpAuth } from "./auth"
import { publicSubagentDetail } from "./subagent-view"
import type { Controller, Environment } from "./types"
import {
  BadRequest,
  answerList,
  maxMessageBytes,
  messageOptions,
  optionalField,
  stringField,
} from "./validation"

export function registerActionRoutes(
  app: Hono<Environment>,
  controller: Controller,
  { assertAuthorized, authorizedBody }: HttpAuth,
) {
  app.post("/api/subagents/read", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected parentThreadId and childId only.")
    const parentThreadId = stringField(body, "parentThreadId")
    const childId = stringField(body, "childId")
    let detail: SubagentDetail
    try {
      detail = await controller.readSubagent(parentThreadId, childId)
    } finally {
      // Child history may be sensitive. Never deliver the result (or an
      // operation-specific error) to a session that expired or was revoked.
      assertAuthorized(c)
    }
    return c.json(publicSubagentDetail(detail))
  })
  // The browser already receives state over SSE. Preserve full responses for
  // older clients and return only the IDs needed to adopt a promoted draft.
  function actionResponse(
    c: Context<Environment>,
    threadId: string,
    message = false,
  ) {
    if (c.req.header("Prefer") !== "return=minimal")
      return c.json(controller.snapshot(threadId))
    const activeThreadId = message && controller.promotedThreadId(threadId)
    return activeThreadId ?
        c.json({ activeThreadId, materializedDraftId: threadId })
      : c.body(null, 204)
  }

  app.post("/api/goal", async (c) => {
    const body = await authorizedBody(c)
    const change = body.change
    if (
      change !== "create"
      && change !== "pause"
      && change !== "resume"
      && change !== "clear"
    )
      throw new BadRequest("Invalid goal action.")
    const activating = change === "create" || change === "resume"
    const allowed = [
      "threadId",
      "change",
      "requestId",
      change === "create" ? "objective" : "expectedGoalId",
      ...(activating ? ["model", "effort", "plan", "fast"] : []),
    ]
    if (Object.keys(body).some((key) => !allowed.includes(key)))
      throw new BadRequest("Invalid goal action.")
    const threadId = stringField(body, "threadId")
    const requestId = stringField(body, "requestId", 128)
    let objective: string | undefined
    if (change === "create") {
      const value = body.objective
      if (
        typeof value !== "string"
        || value.length > maxGoalChars
        || !value.trim()
      )
        throw new BadRequest("Invalid objective.")
      objective = value.trim()
    }
    const expectedGoalId =
      change !== "create" ? stringField(body, "expectedGoalId", 64) : undefined
    if (expectedGoalId && !/^[a-f0-9]{64}$/.test(expectedGoalId))
      throw new BadRequest("Invalid goal identity.")
    const { plan, fast } = messageOptions(body)
    try {
      await controller.changeGoal(threadId, change, requestId, {
        ...(objective && { objective }),
        ...(expectedGoalId && { expectedGoalId }),
        ...(activating && {
          model: optionalField(body, "model"),
          effort: optionalField(body, "effort"),
          plan,
          fast,
        }),
      })
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId, true)
  })
  app.post("/api/preview", async (c) => {
    const body = await authorizedBody(c)
    const projectId = stringField(body, "projectId", 128)
    const path = stringField(body, "path", 4096)
    const source = {
      threadId: stringField(body, "threadId"),
      messageId: stringField(body, "messageId", 4096),
      history: body.history === true,
      childId: optionalField(body, "childId"),
    }
    const file = await controller
      .readPreview(projectId, path, source)
      .catch(() => null)
    assertAuthorized(c)
    if (!file) return c.json({ error: "File unavailable." }, 404)
    return c.body(new Uint8Array(file.bytes), 200, {
      "Content-Type": file.type,
    })
  })

  app.post("/api/diff", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 2)
      throw new BadRequest("Expected threadId and messageId only.")
    const threadId = stringField(body, "threadId")
    const messageId = stringField(body, "messageId")
    try {
      const { diff, revision } = await controller.readDiff(threadId, messageId)
      return c.json({ diff, revision })
    } finally {
      assertAuthorized(c)
    }
  })
  app.post("/api/skills/list", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 1)
      throw new BadRequest("Expected threadId or projectId only.")
    let skills: RemoteSkill[]
    try {
      skills =
        "projectId" in body ?
          await controller.listProjectSkills(
            stringField(body, "projectId", 128),
          )
        : await controller.listSkills(stringField(body, "threadId"))
    } finally {
      assertAuthorized(c)
    }
    return c.json({
      skills: skills.map(({ id, name, description }) => ({
        id,
        name,
        description,
      })),
    })
  })
  app.post("/api/messages", async (c) => {
    const body = await authorizedBody(c, maxMessageBytes)
    const options = messageOptions(body)
    const text =
      options.images?.length && (body.text === undefined || body.text === "") ?
        ""
      : stringField(body, "text", 64 * 1024)
    const threadId = stringField(body, "threadId")
    try {
      await controller.send(
        threadId,
        text,
        optionalField(body, "model"),
        optionalField(body, "effort"),
        stringField(body, "requestId"),
        options,
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId, true)
  })
  app.post("/api/steer", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 4)
      throw new BadRequest(
        "Expected threadId, expectedTurnId, text and requestId only.",
      )
    const threadId = stringField(body, "threadId")
    try {
      await controller.steer(
        threadId,
        stringField(body, "expectedTurnId"),
        stringField(body, "text", 64 * 1024),
        stringField(body, "requestId", 128),
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
  app.post("/api/compact", async (c) => {
    const body = await authorizedBody(c)
    if (Object.keys(body).length !== 1)
      throw new BadRequest("Expected threadId only.")
    const threadId = stringField(body, "threadId")
    try {
      await controller.compact(threadId)
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
  app.post("/api/answers", async (c) => {
    const body = await authorizedBody(c)
    const answers = answerList(body)
    const threadId = stringField(body, "threadId")
    try {
      await controller.approve(
        threadId,
        stringField(body, "approvalId"),
        answers,
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
  for (const action of ["takeover", "interrupt"] as const) {
    app.post(`/api/${action}`, async (c) => {
      const body = await authorizedBody(c)
      if (Object.keys(body).length !== 2)
        throw new BadRequest("Expected threadId and expectedTurnId only.")
      const threadId = stringField(body, "threadId")
      const expectedTurnId = stringField(body, "expectedTurnId")
      try {
        if (action === "takeover")
          await controller.takeControl(threadId, expectedTurnId)
        else await controller.interrupt(threadId, expectedTurnId)
      } finally {
        assertAuthorized(c)
      }
      return actionResponse(c, threadId)
    })
  }
  app.post("/api/approval", async (c) => {
    const body = await authorizedBody(c)
    const decision = body.decision
    if (decision !== "accept" && decision !== "decline")
      throw new BadRequest("Invalid approval decision.")
    const threadId = stringField(body, "threadId")
    try {
      await controller.approve(
        threadId,
        stringField(body, "approvalId"),
        decision,
      )
    } finally {
      assertAuthorized(c)
    }
    return actionResponse(c, threadId)
  })
}
