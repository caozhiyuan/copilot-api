import { Hono } from "hono"

import { forwardError } from "~/lib/http/error"
import { CopilotChatCompletionsContextLengthError } from "~/services/copilot/create-chat-completions"

import { handleCountTokens } from "./count-tokens-handler"
import { handleCompletion } from "./handler"

export const messageRoutes = new Hono()

messageRoutes.post("/", async (c) => {
  try {
    return await handleCompletion(c)
  } catch (error) {
    if (error instanceof CopilotChatCompletionsContextLengthError) {
      return c.json(
        {
          type: "error",
          error: { type: "request_too_large", message: error.message },
        },
        413,
      )
    }
    return await forwardError(c, error)
  }
})

messageRoutes.post("/count_tokens", async (c) => {
  try {
    return await handleCountTokens(c)
  } catch (error) {
    return await forwardError(c, error)
  }
})
