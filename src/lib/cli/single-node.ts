const backendUrls = [
  "COPILOT_API_USAGE_POSTGRES_URL",
  "COPILOT_API_CONFIG_POSTGRES_URL",
  "COPILOT_API_CONFIG_REDIS_URL",
  "COPILOT_API_RATE_LIMIT_REDIS_URL",
  "COPILOT_API_COOLDOWN_REDIS_URL",
] as const

export function assertSingleNodeEnvironment(env: NodeJS.ProcessEnv): void {
  const setting =
    backendUrls.find((name) => env[name] !== undefined)
    ?? (env.COPILOT_API_SHARED_OAUTH === "1" ?
      "COPILOT_API_SHARED_OAUTH"
    : undefined)
  if (setting) {
    throw new Error(
      `${setting} requires the -native-cluster Docker image or a binary built with bun run build:native:cluster. This is a single-node build.`,
    )
  }
}
