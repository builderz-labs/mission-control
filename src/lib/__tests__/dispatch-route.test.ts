import { describe, expect, it } from 'vitest'
import { preserveDispatchSettings, resolveDispatchRoute, type RouteHost } from '../dispatch-route'
import { MODEL_CATALOG } from '../models'

const host: RouteHost = { gateway: false, claude: () => false, codex: () => true, openai: true, minimax: true, anthropic: true, local: true }
function resolve(config: object, runtime?: string, targeted = false, environment = host) {
  return resolveDispatchRoute({ title: 'rename this', agent_config: JSON.stringify(config), agent_runtime_type: runtime }, environment, targeted)
}

describe('assigned task routes', () => {
  it.each(MODEL_CATALOG)('checks $name and its alias against supported transports', model => {
    const expected = ['openai', 'anthropic', 'minimax', 'ollama'].includes(model.provider)
    const result = resolve({ model: { primary: model.name } })
    expect(result.blocked).toBe(!expected)
    expect(resolve({ model: model.alias })).toEqual(result)
  })
  it.each(['unknown', 'fake/gpt-4.1', 'minimax/gpt-4.1', 'anthropic/gpt-4.1', 'openai/claude-opus-4-6', 'gpt-unknown', 'local/', 'local//x'])('blocks %s', dispatchModel => {
    expect(resolve({ dispatchModel }).blocked).toBe(true)
  })
  it('distinguishes defaults, explicit models and target ownership', () => {
    expect(resolve({})).toMatchObject({ model: 'claude-haiku-4-5', source: 'task' })
    expect(resolve({ model: 'sonnet', dispatchModel: 'gpt-4.1' })).toMatchObject({ provider: 'openai', source: 'dispatchModel' })
    expect(resolve({ model: 'sonnet' }, 'openclaw')).toMatchObject({ model: null, source: 'gateway' })
    expect(resolve({ dispatchModel: 'opus' }, 'openclaw', true)).toMatchObject({ model: null, source: 'session' })
    expect(resolve({ dispatchModel: 'external' }).runtime).toBe('external')
  })
  it('pins Claude before targets and refuses fallback', () => {
    const env = { ...host, gateway: true, claude: () => true }
    expect(resolve({}, 'claude', true, env)).toMatchObject({ runtime: 'claude', blocked: false })
    expect(resolve({ model: 'gpt-4.1' }, 'claude', true, env).blocked).toBe(true)
    expect(resolve({}, 'claude', true).blocked).toBe(true)
  })
  it('limits effort to explicit compatible Codex routes', () => {
    const config = { dispatchModel: 'openai/gpt-5.4', dispatchEffort: 'high' }
    expect(resolve(config, 'codex')).toMatchObject({ runtime: 'codex', effort: 'high', blocked: false })
    expect(resolve(config).blocked).toBe(true)
    expect(resolve({ ...config, dispatchEffort: 'unknown' }, 'codex').blocked).toBe(true)
    expect(resolve({ dispatchModel: 'gpt-4.1' }, 'codex').blocked).toBe(true)
  })
})

it('keeps task preferences and restrictions across model sync without retaining stale gateway data', () => {
  const local = { dispatchModel: 'manual', dispatchRuntime: 'codex', dispatchEffort: 'high', dispatchAllowedTools: ['Read'] }
  const imported = JSON.stringify({ model: 'sonnet' })
  const synced = preserveDispatchSettings(imported, JSON.stringify({ ...local, model: 'old', identity: 'old' }))
  expect(JSON.parse(synced!)).toEqual({ model: 'sonnet', ...local })
  expect(preserveDispatchSettings(imported, synced)).toBe(synced)
  expect(JSON.parse(preserveDispatchSettings(null, synced)!)).toEqual(local)
})

it('handles legacy model shapes and rejects runtime conflicts', () => {
  const config = { model: { primary: { primary: 'sonnet' } } }
  expect(resolve(config).model).toBe('claude-sonnet-4-6')
  expect(resolve(config, 'openclaw').source).toBe('gateway')
  expect(resolve({ dispatchRuntime: 'direct', dispatchModel: 'openai-codex/gpt-5.4' }).blocked).toBe(true)
  for (const runtime of ['hermes', 'codex', 'opencode']) expect(resolve({}, runtime, true).blocked).toBe(true)
})

it('allows explicit disk changes and tolerates malformed records', () => {
  const disk = '{"dispatchModel":"manual","dispatchMaxBudgetUsd":1}'
  const saved = '{"dispatchModel":"sonnet","dispatchMaxBudgetUsd":5}'
  expect(preserveDispatchSettings(disk, saved)).toBe(disk)
  for (const old of ['{', 'null', '[]']) expect(preserveDispatchSettings(disk, old)).toBe(disk)
})

it('holds ambiguous imported settings until an operator confirms them', () => {
  expect(resolve({ model: 'sonnet', _dispatchConflict: true })).toMatchObject({ blocked: true, reason: expect.stringContaining('Review') })
})
