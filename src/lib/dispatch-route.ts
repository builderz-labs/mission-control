import { CODEX_EFFORTS, CODEX_MODELS, classifyModelProvider, directModel, getDispatchModelId, getModelByAlias } from './models'

export interface RouteTask {
  title: string
  priority?: string | null
  description?: string | null
  estimated_hours?: number | null
  agent_runtime_type?: string | null
  agent_config?: string | null
}

export interface RouteHost {
  scanDisabled?: boolean
  gateway: boolean
  claude: () => boolean
  codex: () => boolean
  anthropic: boolean
  openai: boolean
  minimax: boolean
  local: boolean
}

export interface DispatchRoute {
  runtime: 'openclaw' | 'claude' | 'codex' | 'direct' | 'external' | 'unsupported'
  provider: string | null
  model: string | null
  source: 'dispatchModel' | 'primary' | 'task' | 'session' | 'gateway' | 'runtime'
  credential: 'host CLI' | 'server key' | 'local endpoint' | 'gateway' | 'unknown'
  effort: string | null
  reason: string
  blocked: boolean
}

function tier(alias: string) {
  return getDispatchModelId(getModelByAlias(alias)!)
}

function taskModel(task: RouteTask): string {
  const text = `${task.title} ${task.description ?? ''}`.toLowerCase()
  const priority = task.priority?.toLowerCase() ?? ''

  // Complex → Opus
  const complexSignals = [
    'debug', 'diagnos', 'architect', 'design system', 'security audit',
    'root cause', 'investigate', 'incident', 'refactor', 'migration',
  ]
  if (priority === 'critical' || complexSignals.some(s => text.includes(s))) {
    return tier('opus')
  }

  // Size heuristics → Opus for large/complex tasks
  const descLength = (task.description ?? '').length
  if (descLength > 2000) return tier('opus')
  if ((task.estimated_hours ?? 0) >= 4) return tier('opus')

  // Routine → Haiku
  const routineSignals = [
    'status check', 'health check', 'format', 'rename', 'summarize',
    'translate', 'quick ', 'simple ', 'routine ', 'minor ',
  ]
  if (routineSignals.some(s => text.includes(s)) && priority !== 'high' && priority !== 'critical') {
    // Catalog carries 'claude-haiku-4-5' (Anthropic's alias for the
    // claude-haiku-4-5-20251001 snapshot) — both resolve to the same model.
    return tier('haiku')
  }

  // Default → Sonnet
  return tier('sonnet')
}

export const EXTERNAL_DISPATCH_MODELS = ['manual', 'external', 'none'] as const

/** Shared by operator preview and the scheduler. No keys, paths or prompts in the result. */
export function resolveDispatchRoute(task: RouteTask, host: RouteHost, targeted = false): DispatchRoute {
  const route: DispatchRoute = {
    runtime: 'unsupported', provider: null, model: null, source: 'runtime',
    credential: 'unknown', effort: null, reason: '', blocked: false,
  }
  const block = (reason: string): DispatchRoute => ({ ...route, blocked: true, reason })
  let config
  try { config = JSON.parse(task.agent_config || '{}') } catch { return block('Invalid agent configuration.') }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return block('Invalid agent configuration.')
  if (config._dispatchConflict === true) return block('Local and saved settings differ. Review and confirm the agent Models settings before dispatch.')
  const override = config.dispatchModel ?? ''
  const rawPrimary = typeof config.model === 'string' ? config.model : config.model?.primary ?? ''
  const primary = typeof rawPrimary === 'object' ? rawPrimary?.primary : rawPrimary
  if (typeof override !== 'string' || typeof primary !== 'string') return block('Invalid model selection.')
  if (EXTERNAL_DISPATCH_MODELS.some(v => v === override.trim().toLowerCase())) {
    route.runtime = 'external'
    return block('Automatic dispatch is disabled for this agent.')
  }
  const pinned = task.agent_runtime_type?.toLowerCase()
  const requested = config.dispatchRuntime || 'auto'
  if (!['auto', 'openclaw', 'direct', 'codex'].includes(requested)) return block('Unsupported task runtime.')
  const claude = pinned === 'claude'
  if (pinned === 'hermes' || pinned === 'opencode') return block('This runtime does not support assigned tasks.')
  if (!claude && targeted) {
    if (requested === 'direct' || requested === 'codex' || (requested === 'auto' && pinned === 'codex')) {
      return block('Remove the OpenClaw session target or select the gateway before dispatch.')
    }
    return { ...route, runtime: 'openclaw', source: 'session', credential: 'gateway',
      reason: 'Target session owns the model and effort. Agent defaults do not apply.' }
  }
  const runtime = claude ? 'claude' : requested === 'auto' ? pinned || 'auto' : requested
  const effort = config.dispatchEffort || null
  if (runtime === 'openclaw' || ((runtime === 'auto' || runtime === 'custom') && host.gateway)) {
    if (effort) return block('OpenClaw manages effort. Clear the override first.')
    return { ...route, runtime: 'openclaw', credential: 'gateway', model: override.trim() || null,
      provider: classifyModelProvider(override) ?? null, source: override.trim() ? 'dispatchModel' : 'gateway',
      reason: override.trim() ? 'Explicit gateway model override.' : 'OpenClaw uses its agent configuration.' }
  }
  if (!['claude', 'codex', 'auto', 'direct', 'custom'].includes(runtime)) return block('Unsupported task runtime.')
  route.source = override.trim() ? 'dispatchModel' : primary.trim() ? 'primary' : 'task'
  const selected = override.trim() || primary.trim()
  if (runtime === 'direct' && /^openai-codex\//i.test(selected)) return block('Choose Codex CLI or an OpenAI API model.')
  const codex = runtime === 'codex' || /^openai-codex\//i.test(selected)
  if (codex && !selected) return block('Choose a Codex model before dispatch.')
  const resolved = directModel(selected || taskModel(task))
  if (!resolved) return block('Unsupported direct model. Choose a supported model or configure a gateway.')
  route.model = resolved.model
  route.provider = resolved.provider
  route.reason = route.source === 'task' ? 'Task complexity selected the model.' :
    route.source === 'primary' ? 'Using the agent primary model.' : 'Explicit task override takes priority.'
  if (claude && (codex || resolved.provider !== 'anthropic')) return block('Claude Code requires an Anthropic model.')
  if (codex && resolved.provider !== 'openai') return block('Codex requires an OpenAI model.')
  route.runtime = 'direct'
  route.credential = resolved.provider === 'local' ? 'local endpoint' : 'server key'
  const needsClaudeProbe = resolved.provider === 'anthropic' && runtime !== 'direct'
  const needsCodexProbe = codex || (resolved.provider === 'openai' && runtime !== 'direct' && !host.openai)
  if (host.scanDisabled && (needsClaudeProbe || needsCodexProbe)) {
    route.runtime = needsCodexProbe ? 'codex' : claude ? 'claude' : 'unsupported'
    route.credential = 'unknown'
    return block('Host scanning is disabled. CLI availability is unknown.')
  }
  if (claude || (needsClaudeProbe && host.claude())) {
    route.runtime = 'claude'
    route.credential = 'host CLI'
    if (claude && !host.claude()) return block('Claude Code is unavailable. No provider fallback.')
  } else if (needsCodexProbe) {
    route.runtime = 'codex'
    route.credential = 'host CLI'
    if (!CODEX_MODELS.some(id => id === resolved.model)) return block('Choose a supported Codex CLI model or configure the OpenAI API.')
    if (!host.codex()) return block('Codex CLI is unavailable.')
  } else if (!host[resolved.provider]) {
    return block('The selected provider is not configured on this host.')
  }
  if (effort) {
    if (route.runtime !== 'codex' || !CODEX_EFFORTS.some(v => v === effort)) return block('Unsupported effort for this runtime.')
    route.effort = effort
  }
  return route
}

// An explicit disk setting wins. Preserve MC-only overrides when the
// imported runtime configuration omits them (including OpenClaw sync).
export function preserveDispatchSettings(imported: string | null, saved: string | null): string | null {
  if (!saved) return imported
  let previous, merged
  try {
    previous = JSON.parse(saved)
    merged = JSON.parse(imported || '{}')
  } catch { return imported }
  if (!previous || !merged || typeof previous !== 'object' || typeof merged !== 'object' ||
      Array.isArray(previous) || Array.isArray(merged)) return imported
  for (const field of ['dispatchRuntime', 'dispatchModel', 'dispatchEffort', 'dispatchAllowedTools', 'dispatchMaxBudgetUsd', 'dispatchCwd']) {
    if (!Object.hasOwn(merged, field) && Object.hasOwn(previous, field)) merged[field] = previous[field]
  }
  return Object.keys(merged).length ? JSON.stringify(merged) : imported
}
