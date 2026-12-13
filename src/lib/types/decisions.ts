export interface DecisionChoiceOption {
  value: string
  description?: string
}

export interface DecisionScoreLevel {
  label: string
  description?: string
}

export interface DecisionPredicateQuestion {
  type: "predicate"
  name: string
  instructions: string
}

export interface DecisionChoiceQuestion {
  type: "choice"
  name: string
  instructions: string
  choices: Array<DecisionChoiceOption>
}

export interface DecisionScoreQuestion {
  type: "score"
  name: string
  instructions: string
  levels: Array<string | DecisionScoreLevel>
}

export type DecisionQuestion =
  | DecisionPredicateQuestion
  | DecisionChoiceQuestion
  | DecisionScoreQuestion
  | (Record<string, unknown> & { name: string; type: string })

export interface DecisionsRequest extends Record<string, unknown> {
  model: string
  input: unknown
  questions: Array<DecisionQuestion>
  stream?: boolean
}

export interface DecisionPredicateAnswer {
  type: "predicate"
  name: string
  probability: number
  confidence?: number
}

export interface DecisionChoiceProbability {
  value: string
  probability: number
}

export interface DecisionChoiceAnswer {
  type: "choice"
  name: string
  choice: string
  probabilities: Array<DecisionChoiceProbability>
  confidence?: number
}

export interface DecisionScoreProbability {
  value: number
  label?: string
  probability: number
}

export interface DecisionScoreAnswer {
  type: "score"
  name: string
  score: number
  probabilities: Array<DecisionScoreProbability>
  confidence?: number
}

export interface DecisionRefusalAnswer {
  type: "refusal"
  name: string
  reason?: string
}

export type DecisionAnswer =
  | DecisionPredicateAnswer
  | DecisionChoiceAnswer
  | DecisionScoreAnswer
  | DecisionRefusalAnswer

export interface DecisionsUsage {
  input_tokens: number
  input_tokens_details?: {
    cached_tokens?: number
    cache_write_tokens?: number
  }
  output_tokens: number
  output_tokens_details?: {
    reasoning_tokens?: number
  }
  total_tokens: number
}

export interface DecisionsResponse {
  model: string
  answers: Array<DecisionAnswer>
  usage?: DecisionsUsage
}

export type SystemOneQuestion =
  | {
      type: "noul"
      instructions: string
    }
  | {
      type: "choice"
      instructions: string
      criteria: Record<string, string>
    }
  | {
      type: "score"
      instructions: string
      criteria: Array<string>
    }

export interface SystemOneRequest {
  model: string
  state: unknown
  questions: Record<string, SystemOneQuestion>
}

export interface SystemOneUsage {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  cached_tokens?: number
  cache_write_tokens?: number
  input_tokens_details?: {
    cached_tokens?: number
    cache_write_tokens?: number
  }
  output_tokens_details?: {
    reasoning_tokens?: number
  }
}

export type SystemOneAnswer =
  | {
      type: "noul"
      noul: number
      confidence?: number
    }
  | {
      type: "choice"
      choice: string
      probabilities: Record<string, number>
      confidence?: number
    }
  | {
      type: "score"
      score: number
      probabilities: Record<string, number>
      confidence?: number
    }
  | {
      type: "refusal"
      reason?: string
    }

export interface SystemOneResponse {
  model?: string
  answers: Record<string, SystemOneAnswer>
  usage?: SystemOneUsage
}
