import { expect, test } from "bun:test"
import {
  imageGenerationStatusText,
  historyMessages,
  turnFailureMessage,
  turnStatusText,
  USAGE_LIMIT_MESSAGE,
} from "../src/server/codex-messages"
import { setupCodex } from "./fixtures/codex"

const remote = setupCodex()

test("projects structured turn failures without exposing raw native text", () => {
  expect(turnFailureMessage({ codexErrorInfo: "usageLimitExceeded" })).toBe(
    USAGE_LIMIT_MESSAGE,
  )
  expect(
    turnFailureMessage({
      codexErrorInfo: "apiKeySpendLimitExceeded",
      message: "PRIVATE_USAGE_DETAIL",
    }),
  ).toBe(USAGE_LIMIT_MESSAGE)
  expect(
    turnFailureMessage({
      codexErrorInfo: {
        responseTooManyFailedAttempts: { httpStatusCode: 429 },
      },
    }),
  ).toBe("Rate limit reached. Wait a moment and try again.")
  expect(
    turnFailureMessage({
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
    }),
  ).toBe(
    "Codex authorization failed. Check sign-in or provider credentials on the host.",
  )
  expect(turnFailureMessage({ codexErrorInfo: "contextWindowExceeded" })).toBe(
    "This conversation is too long for the selected model. Compact it or start a new conversation.",
  )
  expect(turnFailureMessage({ codexErrorInfo: { serverOverloaded: {} } })).toBe(
    "The model service is busy. Try again shortly.",
  )
  expect(turnFailureMessage({ codexErrorInfo: "other" })).toBeNull()
  expect(
    turnFailureMessage({
      codexErrorInfo: {
        responseStreamDisconnected: { httpStatusCode: 503 },
      },
    }),
  ).toBe(
    "The Codex connection was interrupted. Check the host connection and try again.",
  )
  expect(turnFailureMessage({ codexErrorInfo: {} })).toBeNull()
  expect(turnFailureMessage({ codexErrorInfo: { a: {}, b: {} } })).toBeNull()
  expect(
    turnStatusText("failed", { codexErrorInfo: "usageLimitExceeded" }),
  ).toBe("Turn failed · " + USAGE_LIMIT_MESSAGE)
  expect(turnStatusText("failed", { codexErrorInfo: "other" })).toBe(
    "Turn failed",
  )
  expect(turnStatusText("completed")).toBe("Turn completed")
})

test("reports image-generation quota failures in live and saved transcripts", () => {
  expect(
    imageGenerationStatusText({
      status: "failed",
      failure: { type: "usageLimitExceeded", resetsAt: 1760000000 },
    }),
  ).toBe("Image generation failed · " + USAGE_LIMIT_MESSAGE)
  expect(imageGenerationStatusText({ status: "failed" })).toBe(
    "Image generation failed",
  )
  expect(imageGenerationStatusText({ status: "completed" })).toBe(
    "Image generated",
  )
  expect(imageGenerationStatusText({ status: "in_progress" })).toBe(
    "Generating image…",
  )
  expect(imageGenerationStatusText({ status: "unknown" })).toBeNull()
  expect(imageGenerationStatusText({ status: "" })).toBe("Generating image…")
  expect(
    historyMessages([
      {
        id: "image-quota",
        type: "imageGeneration",
        status: "failed",
        failure: { type: "usageLimitExceeded" },
      },
    ]),
  ).toEqual([
    {
      id: "image-quota",
      role: "status",
      text: "Image generation failed · " + USAGE_LIMIT_MESSAGE,
    },
  ])
})

test("surfaces native turn and image-generation failures in the live conversation", async () => {
  const turn = await remote.parallelTask(
    "parallel-quota-live",
    "p",
    "m",
    "high",
  )
  remote.injectNative(turn.id, "turn/completed", {
    turn: {
      id: turn.turn,
      status: "failed",
      error: {
        message: "PRIVATE_TURN_USAGE_DETAIL",
        codexErrorInfo: "usageLimitExceeded",
      },
    },
  })
  const failed = remote.controller.snapshot(turn.id)
  expect(failed.busy).toBe(false)
  expect(failed.messages.map((message) => message.text)).toContain(
    "Turn failed · " + USAGE_LIMIT_MESSAGE,
  )
  expect(JSON.stringify(failed)).not.toContain("PRIVATE_TURN_USAGE_DETAIL")

  const imageTurn = await remote.parallelTask(
    "parallel-image-quota-live",
    "p",
    "m",
    "high",
  )
  remote.injectNative(imageTurn.id, "item/completed", {
    turnId: imageTurn.turn,
    item: {
      id: "image-generation-quota",
      type: "imageGeneration",
      status: "failed",
      failure: {
        type: "usageLimitExceeded",
        limitId: "image_gen",
        resetsAt: 1760000000,
      },
      result: "PRIVATE_GENERATED_IMAGE_DATA",
    },
  })
  const live = remote.controller.snapshot(imageTurn.id)
  expect(live.messages.map((message) => message.text)).toContain(
    "Image generation failed · " + USAGE_LIMIT_MESSAGE,
  )
  expect(JSON.stringify(live)).not.toContain("PRIVATE_GENERATED_IMAGE_DATA")
})
