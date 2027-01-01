import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  claimDb: null as Database.Database | null,
  agentConfig: {} as Record<string, unknown>,
  title: 'Summarize the task',
  metadata: '{}' as string,
  run: vi.fn<(...args: unknown[]) => { changes: number }>(() => ({ changes: 1 })),
  gateway: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 1, stdout: '', stderr: '' })),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, spawnSync: state.spawnSync }
})

vi.mock('../db', () => ({
  getDatabase: () => ({
    prepare: (sql: string) => ({
      all: () => sql.includes('JOIN agents') ? [{
        id: 1,
        title: state.title,
        description: 'Keep the supplied text.',
        status: 'assigned',
        priority: 'medium',
        assigned_to: 'test-agent',
        workspace_id: 1,
        agent_name: 'test-agent',
        agent_id: 1,
        agent_config: JSON.stringify(state.agentConfig),
        metadata: state.metadata,
      }] : [],
      get: () => {
        if (sql.includes('COUNT(*) as c')) return { c: 0 }
        if (sql.includes('SELECT t.metadata FROM tasks t') || sql.includes('SELECT metadata FROM tasks')) return { metadata: state.metadata }
        return undefined
      },
      run: state.claimDb && sql.includes("metadata = json_set") && sql.includes("$.dispatch_claim")
        ? (...args: unknown[]) => state.claimDb!.prepare(sql).run(...args)
        : state.run,
    }),
  }),
  db_helpers: { logActivity: vi.fn() },
}))
vi.mock('../config', () => ({ config: {} }))
vi.mock('../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../event-bus', () => ({ eventBus: { broadcast: vi.fn() } }))
vi.mock('../github-sync-engine', () => ({ syncTaskOutbound: vi.fn() }))
vi.mock('../openclaw-gateway', () => ({ callOpenClawGateway: state.gateway }))
vi.mock('../command', () => ({ runOpenClaw: vi.fn() }))
vi.mock('../sessions', () => ({ getAllGatewaySessions: vi.fn(() => []) }))
vi.mock('../claude-code-sessions', () => ({
  auditClaudeSessionDispatch: vi.fn(),
  ensureClaudeBaseSession: vi.fn(),
  markClaudeBaseSessionMaterialized: vi.fn(),
}))

import { dispatchAssignedTasks, previewDispatch } from '../task-dispatch'

const fetchMock = vi.fn()

beforeEach(() => {
  state.agentConfig = { dispatchRuntime: 'direct' }
  state.title = 'Summarize the task'
  state.metadata = '{}'
  state.run.mockClear()
  state.spawnSync.mockClear()
  state.gateway.mockReset()
  state.gateway.mockResolvedValue({ status: 'accepted', runId: 'run-1' })
  vi.stubEnv('ANTHROPIC_API_KEY', '')
  vi.stubEnv('OPENAI_API_KEY', '')
  vi.stubEnv('MINIMAX_API_KEY', '')
  vi.stubEnv('LOCAL_LLM_ENDPOINT', 'http://127.0.0.1:1234/v1')
  vi.stubEnv('LOCAL_LLM_API_KEY', '')
  vi.stubEnv('MINIMAX_REGION', 'global_en')
  vi.stubEnv('MINIMAX_API_PROTOCOL', 'openai')
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'Completed task' } }] }),
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('direct task dispatch route validation', () => {
  it.each([
    'google/gemini-2.5-flash',
    'groq/llama-3.3-70b-versatile',
    'venice/llama-3.3-70b',
    'moonshot/kimi-k2.5',
    'a-provider/model-that-does-not-exist',
  ])('does not send unsupported direct model %s to another provider', async (model) => {
    state.agentConfig = { dispatchRuntime: 'direct', model: { primary: model } }

    await dispatchAssignedTasks()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.gateway).not.toHaveBeenCalled()
    expect(state.spawnSync).not.toHaveBeenCalled()
    expect(state.run.mock.calls.some(args => args[0] === 'awaiting_owner')).toBe(true)
  })

  it('uses the explicit dispatch model ahead of the saved primary model', async () => {
    state.agentConfig = {
      dispatchRuntime: 'direct',
      dispatchModel: 'openai/gpt-4.1-mini',
      model: { primary: 'anthropic/claude-opus-4-6' },
    }
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-openai-key')

    await dispatchAssignedTasks()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe('gpt-4.1-mini')
    expect(state.gateway).not.toHaveBeenCalled()
  })

  it.each([
    ['openai/gpt-4.1', 'OPENAI_API_KEY', 'synthetic-openai-key', 'https://api.openai.com/v1/chat/completions', 'gpt-4.1'],
    ['minimax/MiniMax-M4', 'MINIMAX_API_KEY', 'synthetic-minimax-key', 'https://api.minimax.io/v1/chat/completions', 'MiniMax-M4'],
    ['local/deepseek/deepseek-chat', '', '', 'http://127.0.0.1:1234/v1/chat/completions', 'deepseek/deepseek-chat'],
  ])('honors supported direct route %s at the transport boundary', async (model, keyName, keyValue, url, wireModel) => {
    state.agentConfig = { dispatchRuntime: 'direct', dispatchModel: model }
    if (keyName) vi.stubEnv(keyName, keyValue)

    await dispatchAssignedTasks()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe(url)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe(wireModel)
    expect(state.gateway).not.toHaveBeenCalled()
  })

  it('preserves the model already selected by an explicit target session', async () => {
    state.agentConfig = { dispatchRuntime: 'openclaw', model: { primary: 'openai/gpt-4.1' } }
    state.metadata = JSON.stringify({ target_session: 'synthetic-session' })

    await dispatchAssignedTasks()

    expect(state.gateway).toHaveBeenCalledTimes(1)
    expect(state.gateway.mock.calls[0][0]).toBe('chat.send')
    expect(state.gateway.mock.calls[0][1]).toMatchObject({ sessionKey: 'synthetic-session' })
    expect(state.gateway.mock.calls[0][1]).not.toHaveProperty('model')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

it('respects disabled host scans without switching to an API key', async () => {
  vi.stubEnv('MC_DISABLE_RUNTIME_SCAN', 'yes')
  vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic')
  for (const [runtime, model] of [['auto', 'sonnet'], ['codex', 'openai/gpt-5.4']]) {
    const route = previewDispatch({ title: '', agent_config: JSON.stringify({ dispatchRuntime: runtime, model }) })
    expect(route).toMatchObject({ blocked: true, reason: expect.stringContaining('unknown') })
  }
  expect(state.spawnSync).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('skips a stale assignment when another process changes the route before claim', async () => {
  const db = state.claimDb = new Database(':memory:')
  try {
    state.agentConfig = { dispatchRuntime: 'direct', model: 'gpt-4.1' }
    vi.stubEnv('OPENAI_API_KEY', 'synthetic')
    db.exec(`CREATE TABLE agents (id INTEGER, workspace_id INTEGER, name TEXT, config TEXT, runtime_type TEXT);
      CREATE TABLE workspaces (id INTEGER, isolation TEXT);
      CREATE TABLE tasks (id INTEGER, workspace_id INTEGER, assigned_to TEXT, status TEXT, updated_at INTEGER,
        metadata TEXT, title TEXT, description TEXT, priority TEXT, estimated_hours INTEGER);
      INSERT INTO workspaces VALUES (1, 'shared');
      INSERT INTO agents VALUES (1, 1, 'test-agent', '{"dispatchModel":"manual"}', NULL);
      INSERT INTO tasks VALUES (1, 1, 'test-agent', 'assigned', 0, '{}', 'Summarize the task', 'Keep the supplied text.', 'medium', NULL)`)
    await dispatchAssignedTasks()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.prepare('SELECT status FROM tasks').get()).toEqual({ status: 'assigned' })
    db.prepare('UPDATE agents SET config = ?').run(JSON.stringify(state.agentConfig))
    db.exec("UPDATE workspaces SET isolation = 'strict'")
    await dispatchAssignedTasks()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.prepare('SELECT status FROM tasks').get()).toEqual({ status: 'assigned' })
    db.exec("UPDATE workspaces SET isolation = 'shared'")
    await dispatchAssignedTasks()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {
    db.close()
    state.claimDb = null
  }
})
