import catalog from './provider-logos.json'
import { subscriptionProviders } from './subscription-providers'

function nameKey(name: string) {
  return name.toLowerCase().replace(/[\s._-]+/gu, '')
}

// Offline SVGs from https://github.com/anomalyco/models.dev/tree/dev/providers
// Optimized with SVGO. Identical logos share one entry (see provider-logos.LICENSE).
const logos = new Map<string, string>()
for (const [id, svg] of Object.entries(catalog.logos)) {
  logos.set(nameKey(id), `data:image/svg+xml,${encodeURIComponent(svg)}`)
}
for (const [id, provider] of Object.entries(subscriptionProviders)) {
  logos.set(nameKey(id), provider.logo)
}

const aliases = {
  ...catalog.aliases,
  copilot: 'github-copilot',
  chatgpt: 'codex',
  grok: 'xai',
  dashscope: 'alibaba-cn',
  qwen: 'alibaba-cn',
  kimi: 'kimi-code-plan-cn',
  moonshot: 'moonshotai',
  claude: 'anthropic',
  gemini: 'google',
  vertex: 'google-vertex',
  glm: 'zai',
  zhipu: 'zai',
  ollama: 'ollama-cloud',
  doubao: 'volcengine',
  mimo: 'xiaomi',
}
for (const [alias, id] of Object.entries(aliases)) {
  const logo = logos.get(nameKey(id))
  if (logo) logos.set(nameKey(alias), logo)
}

export function getProviderLogo(name: string): string | undefined {
  return logos.get(nameKey(name))
}
