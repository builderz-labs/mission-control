/**
 * Model catalog — the single source of truth for dispatchable models.
 *
 * - `name` is `<provider>/<modelId>`, where `<modelId>` is the exact model ID
 *   the provider's API accepts (what dispatch code sends on the wire).
 * - `costPerMTok` is USD per MILLION tokens. The field was previously named
 *   `costPer1k`, but the values were always per-MTok prices — the old name
 *   was a 1000x units footgun. Prices verified against provider docs
 *   2026-07-04 (see per-provider source comments below).
 */
export interface ModelCostPerMTok {
  /** USD per 1M input tokens */
  input: number
  /** USD per 1M output tokens */
  output: number
  /** USD per 1M cached input tokens read */
  cacheRead?: number
  /** USD per 1M cached input tokens written, when supported */
  cacheWrite?: number | null
}

export type ModelInputModality = 'text' | 'image' | 'video'
export type ModelThinkingMode = 'adaptive' | 'disabled' | 'always_on'

export interface ModelConfig {
  alias: string
  name: string
  provider: string
  description: string
  costPerMTok: ModelCostPerMTok
  contextWindow?: number
  inputModalities?: ModelInputModality[]
  thinking?: ModelThinkingMode[]
}

export const MODEL_CATALOG: ModelConfig[] = [
  // Anthropic — https://platform.claude.com/docs/en/about-claude/pricing (verified 2026-07-04)
  { alias: 'haiku', name: 'anthropic/claude-haiku-4-5', provider: 'anthropic', description: 'Ultra-cheap, simple tasks', costPerMTok: { input: 1.0, output: 5.0 } },
  { alias: 'sonnet', name: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', description: 'Standard workhorse', costPerMTok: { input: 3.0, output: 15.0 } },
  { alias: 'opus', name: 'anthropic/claude-opus-4-6', provider: 'anthropic', description: 'Premium quality', costPerMTok: { input: 5.0, output: 25.0 } },
  // OpenAI — https://developers.openai.com/api/docs/models/gpt-4.1 (and sibling model pages, verified 2026-07-04)
  { alias: 'gpt-4.1', name: 'openai/gpt-4.1', provider: 'openai', description: 'GPT-4.1 flagship', costPerMTok: { input: 2.0, output: 8.0 } },
  { alias: 'gpt-4.1-mini', name: 'openai/gpt-4.1-mini', provider: 'openai', description: 'GPT-4.1 Mini, fast + cheap', costPerMTok: { input: 0.4, output: 1.6 } },
  { alias: 'gpt-4.1-nano', name: 'openai/gpt-4.1-nano', provider: 'openai', description: 'GPT-4.1 Nano, ultra-fast', costPerMTok: { input: 0.1, output: 0.4 } },
  // Marked deprecated by OpenAI (still served) — https://developers.openai.com/api/docs/models/codex-mini-latest
  { alias: 'codex-mini', name: 'openai/codex-mini-latest', provider: 'openai', description: 'Codex Mini, optimized for code', costPerMTok: { input: 1.5, output: 6.0 } },
  // Google — https://ai.google.dev/gemini-api/docs/pricing (verified 2026-07-04; Pro rates are the <=200K-token-prompt tier)
  { alias: 'gemini-2.5-pro', name: 'google/gemini-2.5-pro', provider: 'google', description: 'Gemini 2.5 Pro', costPerMTok: { input: 1.25, output: 10.0 } },
  { alias: 'gemini-2.5-flash', name: 'google/gemini-2.5-flash', provider: 'google', description: 'Gemini 2.5 Flash, fast', costPerMTok: { input: 0.3, output: 2.5 } },
  // Local / open-source
  { alias: 'deepseek', name: 'ollama/deepseek-r1:14b', provider: 'ollama', description: 'Local reasoning (free)', costPerMTok: { input: 0.0, output: 0.0 } },
  // Groq (hosted inference) — https://groq.com/pricing (verified 2026-07-04)
  { alias: 'groq-fast', name: 'groq/llama-3.1-8b-instant', provider: 'groq', description: '840 tok/s, ultra fast', costPerMTok: { input: 0.05, output: 0.08 } },
  { alias: 'groq', name: 'groq/llama-3.3-70b-versatile', provider: 'groq', description: 'Fast + quality balance', costPerMTok: { input: 0.59, output: 0.79 } },
  // MiniMax — https://platform.minimax.io/docs/pricing/overview (verified 2026-10-20)
  {
    alias: 'minimax-m3.1-flash',
    name: 'minimax/MiniMax-M3.1-Flash',
    provider: 'minimax',
    description: 'Multimodal coding model with adaptive thinking',
    costPerMTok: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: null },
    contextWindow: 1_000_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: ['adaptive'],
  },
  {
    alias: 'minimax-m4',
    name: 'minimax/MiniMax-M4',
    provider: 'minimax',
    description: 'Multimodal reasoning model',
    costPerMTok: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: null },
    contextWindow: 1_000_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: ['adaptive'],
  },
  {
    // Preserve the existing alias for saved M3 configurations.
    alias: 'minimax',
    name: 'minimax/MiniMax-M3',
    provider: 'minimax',
    description: 'Multimodal model with configurable thinking',
    // Standard tier up to 512k input; longer prompts cost $0.60/$2.40/$0.12.
    costPerMTok: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: null },
    contextWindow: 1_000_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: ['adaptive', 'disabled'],
  },
  // Other providers — Moonshot list price via https://openrouter.ai/moonshotai/kimi-k2.5;
  // Venice https://docs.venice.ai/overview/pricing.
  { alias: 'kimi', name: 'moonshot/kimi-k2.5', provider: 'moonshot', description: 'Alternative provider', costPerMTok: { input: 0.6, output: 3.0 } },
  { alias: 'venice-llama-3.3-70b', name: 'venice/llama-3.3-70b', provider: 'venice', description: 'Venice AI Llama 3.3 70B', costPerMTok: { input: 0.7, output: 2.8 } },
]

// Lookup-only entries keep saved aliases and explicit legacy requests working
// without offering legacy models in ordinary model selectors.
const LEGACY_MODELS: ModelConfig[] = [
  {
    alias: 'minimax-m2.7',
    name: 'minimax/MiniMax-M2.7',
    provider: 'minimax',
    description: 'Text model with always-on thinking',
    costPerMTok: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375 },
    contextWindow: 204_800,
    inputModalities: ['text'],
    thinking: ['always_on'],
  },
]

export function getModelByAlias(alias: string): ModelConfig | undefined {
  return MODEL_CATALOG.find(m => m.alias === alias) ?? LEGACY_MODELS.find(m => m.alias === alias)
}

export function getModelByName(name: string): ModelConfig | undefined {
  return MODEL_CATALOG.find(m => m.name === name) ?? LEGACY_MODELS.find(m => m.name === name)
}

export function getAllModels(): ModelConfig[] {
  return [...MODEL_CATALOG]
}

/**
 * The exact model ID sent to the provider's API — the catalog `name` with the
 * `<provider>/` prefix stripped (e.g. 'anthropic/claude-opus-4-6' → 'claude-opus-4-6').
 */
export function getDispatchModelId(model: ModelConfig): string {
  const idx = model.name.indexOf('/')
  return idx === -1 ? model.name : model.name.slice(idx + 1)
}

/**
 * Classify a model string to its provider using the catalog as the single
 * source of truth. Accepts the catalog `name` ('<provider>/<modelId>'), the
 * bare dispatch model ID, or the catalog alias.
 *
 * Returns undefined for models not in the catalog — callers are expected to
 * apply their own fallback (e.g. the prefix-match rules in
 * `pickProvider()` in task-dispatch.ts), so unknown-model behavior is
 * preserved exactly.
 */
export function classifyModelProvider(model: string): string | undefined {
  const normalized = model.trim().toLowerCase()
  if (!normalized) return undefined
  const entry = [...MODEL_CATALOG, ...LEGACY_MODELS].find(m =>
    m.name.toLowerCase() === normalized
    || getDispatchModelId(m).toLowerCase() === normalized
    || m.alias.toLowerCase() === normalized
  )
  return entry?.provider
}

// Lookup-only IDs used by existing templates and pinned CLI configurations.
// Do not guess support from a vendor prefix or from the shape of an ID.
export const CODEX_MODELS = ['gpt-5.3-codex', 'gpt-5.4', 'gpt-5.5'] as const
export const CODEX_EFFORTS = ['low', 'medium', 'high'] as const
export type DirectProvider = 'anthropic' | 'openai' | 'local' | 'minimax'

export function directModel(value: string): { provider: DirectProvider; model: string } | null {
  const name = value.trim()
  if (!/^[\w][\w.:/-]{0,199}$/.test(name) || name.includes('//') || name.endsWith('/')) return null
  const local = /^(local|ollama|lmstudio|litellm)\/(.+)$/i.exec(name)
  if (local) return { provider: 'local', model: local[2] }
  const normalized = name.toLowerCase()
  const entry = [...MODEL_CATALOG, ...LEGACY_MODELS].find(m =>
    [m.alias, m.name, getDispatchModelId(m)].some(id => id.toLowerCase() === normalized))
  if (entry) {
    const provider = entry.provider === 'ollama' ? 'local' : entry.provider
    if (provider === 'local' || provider === 'anthropic' || provider === 'openai' || provider === 'minimax') {
      return { provider, model: getDispatchModelId(entry) }
    }
    return null
  }
  const claude = name.replace(/^anthropic\//i, '')
  if (['claude-opus-4-5', 'claude-sonnet-4-20250514', 'claude-sonnet-4-5', 'claude-haiku-4-5-20251001'].includes(claude)) {
    return { provider: 'anthropic', model: claude }
  }
  const gpt = name.replace(/^(openai|openai-codex)\//i, '')
  if (CODEX_MODELS.some(id => id === gpt) || ['gpt-4o', 'gpt-4o-mini'].includes(gpt)) {
    return { provider: 'openai', model: gpt }
  }
  // Existing explicit custom MiniMax deployments use provider-qualified IDs.
  if (normalized === 'minimax-m2.1') return { provider: 'minimax', model: 'MiniMax-M2.1' }
  const custom = /^minimax\/([\w.-]+)$/i.exec(name)
  if (!custom) return null
  const known = classifyModelProvider(custom[1]) ?? directModel(custom[1])?.provider
  return known && known !== 'minimax' ? null : { provider: 'minimax', model: custom[1] }
}

// Hermes also accepts models that Mission Control cannot dispatch directly.
const idsFor = (provider: string) => MODEL_CATALOG.filter(m => m.provider === provider).map(getDispatchModelId)
export const HERMES_PROVIDERS = [
  { id: 'anthropic', label: 'Anthropic', env: 'ANTHROPIC_API_KEY', models: [getDispatchModelId(getModelByAlias('sonnet')!), ...idsFor('anthropic').filter(id => !id.includes('sonnet')), 'claude-sonnet-4-5'] },
  { id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY', models: [...idsFor('openai'), 'o3', 'o4-mini', ...CODEX_MODELS] },
  { id: 'openrouter', label: 'OpenRouter', env: 'OPENROUTER_API_KEY', models: [getModelByAlias('sonnet')!.name, 'openai/gpt-4.1', 'google/gemini-2.5-pro', 'meta-llama/llama-4-maverick', 'deepseek/deepseek-r1'] },
  { id: 'google', label: 'Google AI', env: 'GOOGLE_API_KEY', models: [...idsFor('google'), 'gemini-2.0-flash'] },
  { id: 'nous', label: 'Nous Portal', env: 'NOUS_API_KEY', models: ['hermes-3-llama-3.1-70b', 'hermes-3-llama-3.1-8b', 'deephermes-3-llama-3.3-70b'] },
  { id: 'xai', label: 'xAI', env: 'XAI_API_KEY', models: ['grok-3', 'grok-3-mini', 'grok-2'] },
] as const
