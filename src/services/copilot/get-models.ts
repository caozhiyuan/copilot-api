import consola from "consola"

import {
  copilotBaseUrl,
  copilotModelsHeaders,
} from "@copilot-api/runtime/providers/api-config"

import { HTTPError } from "~/lib/http/error"
import { state, type State } from "@copilot-api/runtime/state"
import type { ModelsResponse } from "@copilot-api/core/types/models"

export const getModels = async (
  runtime: State = state,
  signal?: AbortSignal,
  redactError = false,
) => {
  const url = `${copilotBaseUrl(runtime)}/models`
  if (!redactError) consola.info(`Fetching models from ${url}`)
  const response = await fetch(url, {
    headers: copilotModelsHeaders(runtime),
    signal,
  })

  if (!response.ok) {
    if (redactError) throw new Error("GitHub Copilot models request failed.")
    const errorText = await response.clone().text()

    consola.error("Failed to get models response body", errorText)

    throw new HTTPError("Failed to get models", response)
  }

  return (await response.json()) as ModelsResponse
}
