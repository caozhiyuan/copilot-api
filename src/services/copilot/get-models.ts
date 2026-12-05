import consola from "consola"

import {
  copilotBaseUrl,
  copilotModelsHeaders,
} from "~/lib/providers/api-config"

import { HTTPError } from "~/lib/http/error"
import { state, type State } from "~/lib/state"
import type { ModelsResponse } from "~/lib/types/models"

export const getModels = async (
  runtime: State = state,
  signal?: AbortSignal,
) => {
  const url = `${copilotBaseUrl(runtime)}/models`
  consola.info(`Fetching models from ${url}`)
  const response = await fetch(url, {
    headers: copilotModelsHeaders(runtime),
    signal,
  })

  if (!response.ok) {
    const errorText = await response.clone().text()

    consola.error("Failed to get models response body", errorText)

    throw new HTTPError("Failed to get models", response)
  }

  return (await response.json()) as ModelsResponse
}
