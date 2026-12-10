import { Hono } from "hono"

import { forwardError } from "~/lib/http/error"
import { handleMessagesWithSafeguards } from "~/routes/messages/safeguards-route"

import { handleProviderCountTokens } from "./count-tokens-handler"
import { handleProviderMessages } from "./handler"

export const providerMessageRoutes = new Hono()

providerMessageRoutes.post("/", async (c) => {
  try {
    return await handleMessagesWithSafeguards(c, () =>
      handleProviderMessages(c),
    )
  } catch (error) {
    return await forwardError(c, error)
  }
})

providerMessageRoutes.post("/count_tokens", async (c) => {
  try {
    return await handleProviderCountTokens(c)
  } catch (error) {
    return await forwardError(c, error)
  }
})
