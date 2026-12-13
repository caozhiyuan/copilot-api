import { HTTPError } from "~/lib/http/error"
import type {
  DecisionAnswer,
  DecisionChoiceProbability,
  DecisionQuestion,
  DecisionScoreProbability,
  DecisionsRequest,
  DecisionsResponse,
  DecisionsUsage,
  SystemOneQuestion,
  SystemOneRequest,
} from "~/lib/types/decisions"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function createInvalidRequestError(
  message: string,
  code: string,
  param?: string,
): HTTPError {
  return new HTTPError(
    message,
    Response.json(
      {
        error: {
          message,
          type: "invalid_request_error",
          code,
          ...(param ? { param } : {}),
        },
      },
      { status: 400 },
    ),
    { local: true },
  )
}

export function createUpstreamProtocolError(message: string): HTTPError {
  return new HTTPError(
    message,
    Response.json(
      {
        error: {
          message,
          type: "upstream_error",
          code: "invalid_upstream_response",
        },
      },
      { status: 502 },
    ),
  )
}

export function validateDecisionsRequest(body: unknown): DecisionsRequest {
  if (!isRecord(body)) {
    throw createInvalidRequestError(
      "Request body must be a JSON object.",
      "invalid_json",
    )
  }

  if (!isNonBlankString(body.model)) {
    throw createInvalidRequestError(
      "The 'model' field is required.",
      "missing_model",
      "model",
    )
  }

  if (body.stream === true) {
    throw createInvalidRequestError(
      "The Decisions API does not support streaming responses.",
      "unsupported_stream",
      "stream",
    )
  }

  if (body.input === undefined || body.input === null) {
    throw createInvalidRequestError(
      "The 'input' field is required.",
      "missing_required_parameter",
      "input",
    )
  }

  if (!Array.isArray(body.questions) || body.questions.length === 0) {
    throw createInvalidRequestError(
      "The 'questions' field must be a non-empty array.",
      "invalid_request_error",
      "questions",
    )
  }

  const seenNames = new Set<string>()
  for (const [index, question] of body.questions.entries()) {
    const field = `questions[${index}]`
    if (!isRecord(question)) {
      throw createInvalidRequestError(
        `${field} must be an object.`,
        "invalid_type",
        field,
      )
    }
    if (!isNonBlankString(question.name)) {
      throw createInvalidRequestError(
        `${field}.name is required.`,
        "missing_required_parameter",
        `${field}.name`,
      )
    }
    if (!isNonBlankString(question.type)) {
      throw createInvalidRequestError(
        `${field}.type is required.`,
        "missing_required_parameter",
        `${field}.type`,
      )
    }
    if (seenNames.has(question.name)) {
      throw createInvalidRequestError(
        `${field}.name must be unique.`,
        "duplicate_question_name",
        `${field}.name`,
      )
    }
    seenNames.add(question.name)
  }

  return body as DecisionsRequest
}

function isImageContentPart(part: unknown): boolean {
  if (!isRecord(part)) return false
  if (part.type === "input_image") return true
  return part.type === "image_url" && part.image_url !== undefined
}

export function hasDecisionInputImages(input: unknown): boolean {
  if (!Array.isArray(input)) return false
  for (const item of input) {
    if (isImageContentPart(item)) return true
    if (isRecord(item)) {
      if (
        Array.isArray(item.content)
        && item.content.some(isImageContentPart)
      ) {
        return true
      }
      if (Array.isArray(item.output) && item.output.some(isImageContentPart)) {
        return true
      }
    }
  }
  return false
}

function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return null
  const parts: Array<string> = []
  for (const part of content) {
    if (!isRecord(part)) return null
    if (
      (part.type === "input_text"
        || part.type === "output_text"
        || part.type === "text")
      && typeof part.text === "string"
    ) {
      parts.push(part.text)
    } else {
      return null
    }
  }
  return parts.join("\n")
}

function translateInputToSystemOneState(input: unknown): unknown {
  if (typeof input === "string") {
    if (!input.trim()) {
      throw createInvalidRequestError(
        "The 'input' field must not be empty.",
        "invalid_request_error",
        "input",
      )
    }
    return input
  }

  if (Array.isArray(input) && input.length > 0) {
    const messages: Array<{ role: string; text: string }> = []
    let allMessages = true
    for (const item of input) {
      if (!isRecord(item) || !isNonBlankString(item.role)) {
        allMessages = false
        break
      }
      const text = extractMessageText(item.content)
      if (text === null) {
        allMessages = false
        break
      }
      messages.push({ role: item.role.trim(), text })
    }
    if (allMessages) {
      const flattened =
        messages.length === 1 && messages[0].role === "user" ?
          messages[0].text
        : messages.map((msg) => `${msg.role}: ${msg.text}`).join("\n\n")
      if (
        !flattened.trim()
        || messages.every((message) => !message.text.trim())
      ) {
        throw createInvalidRequestError(
          "The 'input' field must not be empty.",
          "invalid_request_error",
          "input",
        )
      }
      return flattened
    }
  }

  return input
}

function translateQuestionToSystemOne(
  question: DecisionQuestion,
  index: number,
): SystemOneQuestion {
  const field = `questions[${index}]`
  if (!isNonBlankString(question.instructions)) {
    throw createInvalidRequestError(
      `${field}.instructions is required.`,
      "missing_required_parameter",
      `${field}.instructions`,
    )
  }

  if (question.type === "predicate") {
    return {
      type: "noul",
      instructions: question.instructions,
    }
  }

  if (question.type === "choice") {
    const choices = question.choices
    if (!Array.isArray(choices) || choices.length < 2) {
      throw createInvalidRequestError(
        `${field}.choices must contain at least 2 options.`,
        "invalid_request_error",
        `${field}.choices`,
      )
    }

    const criteria = Object.create(null) as Record<string, string>
    for (const [choiceIndex, option] of choices.entries()) {
      const choiceField = `${field}.choices[${choiceIndex}]`
      if (!isRecord(option) || !isNonBlankString(option.value)) {
        throw createInvalidRequestError(
          `${choiceField}.value is required.`,
          "missing_required_parameter",
          `${choiceField}.value`,
        )
      }
      if (Object.hasOwn(criteria, option.value)) {
        throw createInvalidRequestError(
          `${choiceField}.value must be unique.`,
          "duplicate_choice_value",
          `${choiceField}.value`,
        )
      }
      criteria[option.value] =
        isNonBlankString(option.description) ? option.description : option.value
    }

    return {
      type: "choice",
      instructions: question.instructions,
      criteria,
    }
  }

  if (question.type === "score") {
    const levels = question.levels
    if (!Array.isArray(levels) || levels.length < 2) {
      throw createInvalidRequestError(
        `${field}.levels must contain at least 2 levels.`,
        "invalid_request_error",
        `${field}.levels`,
      )
    }

    const criteria: Array<string> = []
    for (const [levelIndex, level] of levels.entries()) {
      const levelField = `${field}.levels[${levelIndex}]`
      if (isNonBlankString(level)) {
        criteria.push(level.trim())
        continue
      }
      if (isRecord(level) && isNonBlankString(level.label)) {
        const label = level.label.trim()
        const description =
          isNonBlankString(level.description) ? level.description.trim() : ""
        criteria.push(description ? `${label}: ${description}` : label)
        continue
      }
      throw createInvalidRequestError(
        `${levelField} must be a non-empty string or an object with a label.`,
        "invalid_type",
        levelField,
      )
    }

    return {
      type: "score",
      instructions: question.instructions,
      criteria,
    }
  }

  throw createInvalidRequestError(
    `Unsupported question type '${question.type}' at ${field}.type.`,
    "unsupported_question_type",
    `${field}.type`,
  )
}

export function translateDecisionsToSystemOneRequest(
  request: DecisionsRequest,
  targetModelId: string,
): SystemOneRequest {
  if (hasDecisionInputImages(request.input)) {
    throw createInvalidRequestError(
      `Model '${targetModelId}' uses System One and does not support image inputs. Use a vision-capable decision model such as 'gpt-6-luna-decisions'.`,
      "unsupported_multimodal_input",
      "input",
    )
  }

  const questions = Object.create(null) as Record<string, SystemOneQuestion>
  for (const [index, question] of request.questions.entries()) {
    questions[question.name] = translateQuestionToSystemOne(question, index)
  }

  return {
    model: targetModelId,
    state: translateInputToSystemOneState(request.input),
    questions,
  }
}

function readFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw createUpstreamProtocolError(
      `Invalid System One response: '${field}' must be a finite number.`,
    )
  }
  return value
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function translateSystemOneChoiceProbabilities(
  rawProbabilities: unknown,
  question: DecisionQuestion,
  name: string,
): Array<DecisionChoiceProbability> {
  if (!isRecord(rawProbabilities)) {
    throw createUpstreamProtocolError(
      `Invalid System One response: 'answers.${name}.probabilities' must be an object.`,
    )
  }

  const ordered: Array<DecisionChoiceProbability> = []
  const seen = new Set<string>()
  const requestedChoices: Array<unknown> =
    "choices" in question && Array.isArray(question.choices) ?
      question.choices
    : []

  for (const choice of requestedChoices) {
    if (!isRecord(choice) || typeof choice.value !== "string") continue
    if (!Object.hasOwn(rawProbabilities, choice.value)) continue
    seen.add(choice.value)
    ordered.push({
      value: choice.value,
      probability: readFiniteNumber(
        rawProbabilities[choice.value],
        `answers.${name}.probabilities.${choice.value}`,
      ),
    })
  }

  for (const [key, value] of Object.entries(rawProbabilities)) {
    if (seen.has(key)) continue
    ordered.push({
      value: key,
      probability: readFiniteNumber(
        value,
        `answers.${name}.probabilities.${key}`,
      ),
    })
  }

  return ordered
}

function resolveScoreLevelLabel(
  question: DecisionQuestion,
  index: number,
): string | undefined {
  if (!("levels" in question) || !Array.isArray(question.levels)) {
    return undefined
  }
  const level: unknown = question.levels[index]
  if (isNonBlankString(level)) return level.trim()
  if (isRecord(level) && isNonBlankString(level.label)) {
    return level.label.trim()
  }
  return undefined
}

function translateSystemOneScoreProbabilities(
  rawProbabilities: unknown,
  question: DecisionQuestion,
  name: string,
): Array<DecisionScoreProbability> {
  if (!isRecord(rawProbabilities)) {
    throw createUpstreamProtocolError(
      `Invalid System One response: 'answers.${name}.probabilities' must be an object.`,
    )
  }

  const entries = Object.entries(rawProbabilities).map(([key, value]) => {
    const trimmedKey = key.trim()
    const numericKey = Number(trimmedKey)
    if (!/^-?\d+$/u.test(trimmedKey) || !Number.isSafeInteger(numericKey)) {
      throw createUpstreamProtocolError(
        `Invalid System One response: 'answers.${name}.probabilities.${key}' key must be an integer.`,
      )
    }
    const label = resolveScoreLevelLabel(question, numericKey)
    return {
      value: numericKey,
      ...(label !== undefined ? { label } : {}),
      probability: readFiniteNumber(
        value,
        `answers.${name}.probabilities.${key}`,
      ),
    }
  })

  entries.sort((a, b) => a.value - b.value)
  return entries
}

function translateSystemOneAnswer(
  entry: unknown,
  question: DecisionQuestion,
): DecisionAnswer {
  const name = question.name
  if (!isRecord(entry) || !isNonBlankString(entry.type)) {
    throw createUpstreamProtocolError(
      `Invalid System One response: missing answer for '${name}'.`,
    )
  }

  if (entry.type === "refusal") {
    return {
      type: "refusal",
      name,
      ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
    }
  }

  const confidence = readOptionalNumber(entry.confidence)

  if (entry.type === "noul" || entry.type === "predicate") {
    const probability = readFiniteNumber(
      entry.noul ?? entry.probability,
      `answers.${name}.noul`,
    )
    return {
      type: "predicate",
      name,
      probability,
      ...(confidence !== undefined ? { confidence } : {}),
    }
  }

  if (entry.type === "choice") {
    if (typeof entry.choice !== "string") {
      throw createUpstreamProtocolError(
        `Invalid System One response: 'answers.${name}.choice' must be a string.`,
      )
    }
    return {
      type: "choice",
      name,
      choice: entry.choice,
      probabilities: translateSystemOneChoiceProbabilities(
        entry.probabilities,
        question,
        name,
      ),
      ...(confidence !== undefined ? { confidence } : {}),
    }
  }

  if (entry.type === "score") {
    return {
      type: "score",
      name,
      score: readFiniteNumber(entry.score, `answers.${name}.score`),
      probabilities: translateSystemOneScoreProbabilities(
        entry.probabilities,
        question,
        name,
      ),
      ...(confidence !== undefined ? { confidence } : {}),
    }
  }

  throw createUpstreamProtocolError(
    `Invalid System One response: unsupported answer type '${entry.type}' for '${name}'.`,
  )
}

function translateSystemOneUsage(
  rawUsage: unknown,
): DecisionsUsage | undefined {
  if (!isRecord(rawUsage)) return undefined

  const inputDetails =
    isRecord(rawUsage.input_tokens_details) ?
      rawUsage.input_tokens_details
    : undefined
  const outputDetails =
    isRecord(rawUsage.output_tokens_details) ?
      rawUsage.output_tokens_details
    : undefined

  const inputTokens = readOptionalNumber(rawUsage.input_tokens) ?? 0
  const outputTokens = readOptionalNumber(rawUsage.output_tokens) ?? 0
  const cachedTokens =
    readOptionalNumber(inputDetails?.cached_tokens)
    ?? readOptionalNumber(rawUsage.cached_tokens)
    ?? 0
  const cacheWriteTokens =
    readOptionalNumber(inputDetails?.cache_write_tokens)
    ?? readOptionalNumber(rawUsage.cache_write_tokens)
    ?? 0
  const reasoningTokens =
    readOptionalNumber(outputDetails?.reasoning_tokens) ?? 0
  const totalTokens =
    readOptionalNumber(rawUsage.total_tokens) ?? inputTokens + outputTokens

  return {
    input_tokens: inputTokens,
    input_tokens_details: {
      cached_tokens: cachedTokens,
      cache_write_tokens: cacheWriteTokens,
    },
    output_tokens: outputTokens,
    output_tokens_details: {
      reasoning_tokens: reasoningTokens,
    },
    total_tokens: totalTokens,
  }
}

export function translateSystemOneToDecisionsResponse(
  rawResponse: unknown,
  request: DecisionsRequest,
  fallbackModel: string,
): DecisionsResponse {
  if (!isRecord(rawResponse) || !isRecord(rawResponse.answers)) {
    throw createUpstreamProtocolError(
      "Invalid System One response: expected an object with an 'answers' map.",
    )
  }

  const rawAnswers = rawResponse.answers
  const answers = request.questions.map((question) =>
    translateSystemOneAnswer(
      Object.hasOwn(rawAnswers, question.name) ?
        rawAnswers[question.name]
      : undefined,
      question,
    ),
  )
  const usage = translateSystemOneUsage(rawResponse.usage)
  const model =
    isNonBlankString(rawResponse.model) ? rawResponse.model : fallbackModel

  return {
    model,
    answers,
    ...(usage ? { usage } : {}),
  }
}
