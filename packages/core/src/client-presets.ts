export const CLAUDE_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
  CLAUDE_CODE_AUTO_MODE_SERVER: "0",
  DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
  CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "true",
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
  CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
  CLAUDE_CODE_EFFORT_LEVEL: "max",
  MCP_CONNECT_TIMEOUT_MS: "20000",
}

export const CODEX_ENABLED_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "max",
] as const

export const CODEX_STATIC_DEFAULTS = {
  modelReasoningSummary: "auto",
  planModeReasoningEffort: "max",
  modelContextWindow: 400000,
  suppressUnstableFeaturesWarning: true,
  serviceTier: "default",
  providerSupportsStandaloneWebSearch: true,
  providerRequestMaxRetries: 3,
  providerStreamMaxRetries: 3,
  providerStreamIdleTimeoutMs: 300000,
  featureRemoteCompactionV2: true,
  featureApiKeyModelDiscovery: true,
  featureStandaloneWebSearch: true,
  featureDeferMailboxPreemption: true,
  featureInstantInterrupt: false,
  featureUnifiedImageBudget: false,
  tuiCollapseTurnDetails: false,
  analyticsEnabled: false,
} as const
