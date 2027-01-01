import { hostConfig } from './host-config'
export { hostConfig } from './host-config'
import { spawn } from 'node:child_process'
import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute } from 'node:path'
import { getRuntimeCapabilities, getRuntimeMeta } from '../agent-runtimes'
import * as catalog from '../models'

export const providers = ['claude', 'codex', 'opencode', 'hermes', 'openclaw', 'local'] as const
export type Provider = typeof providers[number]
type Probe = (binary: string, args: string[]) => Promise<boolean | null>
const status: Probe = (binary, args) => new Promise(resolve => {
  // Ignore all stdout/stderr, including account details. No shell, prompts or login.
  const child = spawn(binary, args, {
    timeout: 4000, killSignal: 'SIGKILL', stdio: 'ignore', cwd: '/',
    env: { HOME: process.env.HOME, PATH: process.env.PATH, CI: '1', NODE_ENV: 'production' },
  })
  child.once('error', () => resolve(null))
  child.once('close', code => resolve(code === 0 ? true : code === 1 ? false : null))
})

// The scheduler owns route parsing. Older installations lack the exact-route
// contract and must not present gateway, direct or Codex pins as supported.
const routing = catalog as typeof catalog & {
  CODEX_MODELS?: readonly string[]
  CODEX_EFFORTS?: readonly string[]
  directModel?: (model: string) => { provider: string; model: string } | null
}

function allowedModels(raw?: string) {
  return [...new Set((raw ?? '').split(',').map(s => s.trim()).filter(s =>
    /^[\w][\w.:/-]{0,119}$/.test(s) && !s.includes('//') && !s.endsWith('/')
  ))].slice(0, 64)
}

function loopback(endpoint?: string) {
  try {
    const url = new URL(endpoint ?? '')
    return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}

export function scanDisabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(env.MC_DISABLE_RUNTIME_SCAN?.trim() ?? '')
}

export interface Evidence {
  provider: Provider
  name: string
  models: string[]
  efforts: string[]
  supported: boolean
  installed: boolean | null
  authenticated: boolean | null
  reachable: boolean | null
  authorized: false
  checkedAt: number | null
  reason: string | null
}

// Reading the workspace never runs a binary or contacts a provider.
export function inventory(env = process.env): Evidence[] {
  return providers.map(provider => {
    const local = provider === 'local'
    const models = provider === 'claude' ? catalog.MODEL_CATALOG.filter(m => m.provider === 'anthropic').map(m => m.name)
      : provider === 'codex' ? (routing.CODEX_MODELS ?? []).map(m => 'openai-codex/' + m)
      : provider === 'openclaw' ? allowedModels(env.MC_LOCAL_OPENCLAW_MODELS)
        .filter(id => !['manual', 'external', 'none'].includes(id.toLowerCase()))
      : local ? allowedModels(env.MC_LOCAL_PROVIDER_MODELS).map(id => 'local/' + id)
        .filter(id => routing.directModel?.(id)?.provider === 'local') : []
    const efforts = provider === 'codex' ? [...(routing.CODEX_EFFORTS ?? [])] : []
    const supported = local ? !!routing.directModel : getRuntimeCapabilities(provider).dispatch
    const reason = provider === 'opencode' ? 'OpenCode supports session inspection only. It cannot run assigned tasks.'
      : provider === 'hermes' ? 'Hermes supports profile setup only. It cannot run assigned tasks.'
      : !supported || (provider === 'codex' && !efforts.length) || (provider === 'openclaw' && !routing.directModel)
        ? 'This version cannot pin the requested route.'
      : local && !loopback(env.LOCAL_LLM_ENDPOINT) ? 'Configure a loopback model endpoint on this host.'
      : !models.length ? 'The host has no approved models for this route.'
      : null
    return {
      provider, name: local ? 'Local models' : getRuntimeMeta(provider)!.name,
      models, efforts, supported, reason, installed: null, authenticated: null,
      authorized: false, reachable: null, checkedAt: null,
    }
  })
}

export async function discover(env = process.env, probe = status): Promise<Evidence[]> {
  if (!hostConfig(env) || scanDisabled(env)) return []
  return Promise.all(inventory(env).map(async item => {
    const { provider } = item
    const binary = provider === 'local' ? undefined : env['MC_LOCAL_' + provider.toUpperCase() + '_BIN']
    if (binary && isAbsolute(binary)) {
      try {
        await access(binary, constants.X_OK)
        item.installed = (await stat(binary)).isFile()
        if (item.installed && (provider === 'claude' || provider === 'codex')) {
          item.authenticated = await probe(binary, provider === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'])
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') item.installed = false
      }
    }
    if (!item.reason) {
      const cli = provider === 'claude' || provider === 'codex'
      item.reason = cli && item.installed !== true ? 'Check the configured CLI executable on the host.'
        : cli && item.authenticated !== true ? 'Confirm the CLI login on the host before previewing.'
        : null
    }
    item.checkedAt = Date.now()
    return item
  }))
}

export function preview(evidence: Evidence[], provider: Provider, model: string, effort: string | null) {
  const runtime = evidence.find(r => r.provider === provider)
  if (!runtime?.supported || !runtime.checkedAt || runtime.reason || !runtime.models.includes(model)) return null
  if (provider === 'local' || provider === 'openclaw') {
    if (effort !== null) return null
    return { runtime_type: provider === 'local' ? 'custom' : 'openclaw',
      config: { dispatchRuntime: provider === 'local' ? 'direct' : 'openclaw', dispatchModel: model } }
  }
  if (!runtime.installed || !runtime.authenticated) return null
  if (provider === 'claude') return effort === null ? { runtime_type: 'claude', config: { dispatchModel: model } } : null
  if (provider !== 'codex' || !effort || !runtime.efforts.includes(effort)) return null
  return { runtime_type: 'codex', config: { dispatchRuntime: 'codex', dispatchModel: model, dispatchEffort: effort } }
}
