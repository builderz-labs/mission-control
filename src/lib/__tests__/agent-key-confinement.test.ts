import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Real auth, guards and migrated SQLite. Only outbound calls are stubbed.
const dataDir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs')
  const os = process.getBuiltinModule('node:os')
  const path = process.getBuiltinModule('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-agent-key-'))
  Object.assign(process.env, {
    HOME: dir,
    MISSION_CONTROL_DATA_DIR: dir,
    MISSION_CONTROL_DB_PATH: path.join(dir, 'test.db'),
    MISSION_CONTROL_TOKENS_PATH: path.join(dir, 'tokens.json'),
    MISSION_CONTROL_TEST_MODE: '1',
    OPENCLAW_STATE_DIR: path.join(dir, 'openclaw'),
    AUTH_SECRET: 'test-auth-secret',
    API_KEY: 'test-global-key',
    // Must stay unused: set before import so a module-level read would see it.
    MC_PROXY_AUTH_TRUSTED_IPS: '127.0.0.1',
  })
  delete process.env.OPENCLAW_CONFIG_PATH
  return dir
})
const gateway = vi.hoisted(() => ({ call: vi.fn(async () => ({ status: 'started' })) }))
const command = vi.hoisted(() => ({
  runOpenClaw: vi.fn(async () => ({ stdout: '{}', stderr: '', code: 0 })),
  runCommand: vi.fn(async (..._args: unknown[]) => ({ stdout: '{}', stderr: '', code: 0 })),
  runClawdbot: vi.fn(async () => ({ stdout: '{}', stderr: '', code: 0 })),
}))
vi.mock('@/lib/openclaw-gateway', () => ({ callOpenClawGateway: gateway.call, parseGatewayJsonOutput: vi.fn() }))
vi.mock('@/lib/command', () => command)
vi.mock('@/lib/logger', () => {
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), child: () => logger }
  return { logger }
})

import { getDatabase } from '@/lib/db'
import { hashApiKey } from '@/lib/auth'
import { eventBus } from '@/lib/event-bus'

type Key = 'alice' | 'viewer' | 'admin' | 'global'
const KEYS: Record<Key, string> = {
  alice: 'mca_alice_operator',
  viewer: 'mca_alice_viewer',
  admin: 'mca_alice_admin',
  global: 'test-global-key',
}
const ids = { alice: 0, bob: 0, aliceTask: 0, bobTask: 0, project: 0 }

async function call(
  key: Key,
  method: string,
  route: string,
  { path = route, body, params = {}, headers = {} }: {
    path?: string
    body?: unknown
    params?: Record<string, string>
    headers?: Record<string, string>
  } = {},
) {
  const modulePath = `@/app/api/${route}/route`
  const mod = await import(modulePath)
  const request = new NextRequest(`http://localhost/api/${path}`, {
    method,
    headers: { 'x-api-key': KEYS[key], 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const response: Response = await mod[method](request, { params: Promise.resolve(params) })
  return response
}

async function json(response: Response) {
  return (await response.json()) as any
}

beforeAll(() => {
  const db = getDatabase()
  const agent = db.prepare(`
    INSERT INTO agents (name, role, status, session_key, config, workspace_id) VALUES (?, 'coder', 'idle', ?, ?, 1)
  `)
  ids.alice = Number(agent.run('alice', 'agent:alice:main', '{}').lastInsertRowid)
  ids.bob = Number(agent.run('bob', 'agent:bob:main', '{}').lastInsertRowid)
  const key = db.prepare(`
    INSERT INTO agent_api_keys (agent_id, workspace_id, name, key_hash, key_prefix, scopes) VALUES (?, 1, ?, ?, 'mca_', ?)
  `)
  key.run(ids.alice, 'operator', hashApiKey(KEYS.alice), '["operator"]')
  key.run(ids.alice, 'viewer', hashApiKey(KEYS.viewer), '["viewer"]')
  key.run(ids.alice, 'admin', hashApiKey(KEYS.admin), '["admin"]')
  ids.project = (db.prepare('SELECT id FROM projects WHERE workspace_id = 1 LIMIT 1').get() as { id: number }).id
})

beforeEach(() => {
  gateway.call.mockClear()
  command.runOpenClaw.mockClear()
  const db = getDatabase()
  for (const table of ['tasks', 'runs', 'messages', 'notifications', 'activities', 'token_usage', 'direct_connections', 'quality_reviews']) {
    db.prepare(`DELETE FROM ${table}`).run()
  }
  const task = db.prepare(`
    INSERT INTO tasks (title, status, priority, assigned_to, created_by, project_id, metadata, workspace_id)
    VALUES (?, 'in_progress', 'medium', ?, 'system', ?, ?, 1)
  `)
  ids.aliceTask = Number(task.run('alice work', 'alice', ids.project, '{"dispatchMaxBudgetUsd":1}').lastInsertRowid)
  ids.bobTask = Number(task.run('bob secret work', 'bob', ids.project, '{}').lastInsertRowid)
  const run = db.prepare(`
    INSERT INTO runs (id, agent_id, agent_name, runtime, status, started_at, steps, tools_available, lineage, tags, metadata, workspace_id)
    VALUES (?, ?, ?, 'test', 'running', '2026-01-01T00:00:00Z', '[]', '[]', '[]', '[]', '{}', 1)
  `)
  run.run('run-alice', 'alice', 'alice')
  run.run('run-bob', 'bob', 'bob')
})

afterAll(() => {
  getDatabase().close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('event streams', () => {
  it.each(['v1/runs/stream', 'events'])('%s delivers only the calling agent’s events', async (route) => {
    const read = async (key: Key) => {
      const response = await call(key, 'GET', route)
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      const pump = (async () => {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) return
          text += decoder.decode(value)
          if (text.includes('last-event')) return
        }
      })()
      eventBus.broadcast('run.created', { id: 'bob-run-event', agent_id: 'bob', workspace_id: 1 })
      eventBus.broadcast('agent.updated', { id: ids.bob, name: 'bob', workspace_id: 1, config: 'bob-config' })
      eventBus.broadcast('task.updated', { id: ids.bobTask, title: 'bob-task-event', workspace_id: 1 })
      eventBus.broadcast('run.created', { id: 'other-workspace', agent_id: 'alice', workspace_id: 2 })
      eventBus.broadcast('run.created', { id: 'last-event', agent_id: 'alice', workspace_id: 1 })
      await pump
      await reader.cancel()
      return text
    }

    const agentText = await read('viewer')
    expect(agentText).toContain('last-event')
    expect(agentText).not.toMatch(/bob|other-workspace/)

    const adminText = await read('global')
    expect(adminText).toContain('bob-run-event')
    expect(adminText).not.toContain('other-workspace')
  })
})

describe('runs', () => {
  it.each([
    ['GET', 'v1/runs/[run_id]', undefined],
    ['PATCH', 'v1/runs/[run_id]', { status: 'completed' }],
    ['PUT', 'v1/runs/[run_id]/eval', { pass: true, score: 1, task_type: 'x' }],
    ['GET', 'v1/runs/[run_id]/provenance', undefined],
  ])('%s %s is limited to the agent’s own run', async (method, route, body) => {
    const own = await call('alice', method, route, { params: { run_id: 'run-alice' }, body })
    const other = await call('alice', method, route, { params: { run_id: 'run-bob' }, body })
    const admin = await call('global', method, route, { params: { run_id: 'run-bob' }, body })
    expect(own.status).toBeLessThan(300)
    expect(other.status).toBe(403)
    expect(admin.status).toBeLessThan(300)
  })

  it('records a run under the key’s own name', async () => {
    const response = await call('alice', 'POST', 'v1/runs', {
      body: { id: 'run-new', agent_id: 'alice', agent_name: 'bob', status: 'running', started_at: '2026-01-01T00:00:00Z' },
    })
    expect(response.status).toBe(201)
    expect(getDatabase().prepare("SELECT agent_name FROM runs WHERE id = 'run-new'").get()).toEqual({ agent_name: 'alice' })
  })
})

describe('operator functions refuse agent keys', () => {
  const cases: Array<[string, string]> = [
    ['GET', 'exec-approvals'], ['PUT', 'exec-approvals'], ['POST', 'exec-approvals'],
    ['POST', 'spawn'], ['POST', 'sessions/continue'], ['POST', 'quality-review'],
    ['GET', 'nodes'], ['POST', 'nodes'],
    ['POST', 'skills'], ['PUT', 'skills'], ['DELETE', 'skills'],
    ['POST', 'notifications/deliver'], ['GET', 'github'], ['POST', 'github'], ['POST', 'github/sync'],
    ['POST', 'gnap'], ['GET', 'channels'], ['POST', 'channels'],
    ['POST', 'local/terminal'], ['POST', 'local/flight-deck'], ['GET', 'local/agents-doc'],
    ['GET', 'claude/sessions'], ['POST', 'claude/sessions'], ['GET', 'chat/session-prefs'], ['PATCH', 'chat/session-prefs'],
    ['GET', 'sessions/transcript'], ['POST', 'pty/attach'], ['GET', 'pty/attach'],
    ['POST', 'pipelines'], ['PUT', 'pipelines'], ['DELETE', 'pipelines'], ['GET', 'pipelines/run'], ['POST', 'pipelines/run'],
    ['POST', 'workflows'], ['PUT', 'workflows'], ['DELETE', 'workflows'],
    ['POST', 'projects'], ['PATCH', 'projects/[id]'], ['POST', 'projects/[id]/agents'], ['DELETE', 'projects/[id]/agents'],
    ['POST', 'alerts'], ['PUT', 'alerts'], ['POST', 'standup'],
    ['GET', 'system-monitor'], ['GET', 'logs'], ['POST', 'logs'], ['GET', 'claude-tasks'],
    ['GET', 'hermes/memory'], ['GET', 'hermes/tasks'],
    ['GET', 'gateways'], ['POST', 'gateways/health'], ['GET', 'gateways/health/history'], ['GET', 'gateways/discover'],
  ]
  it.each(cases)('%s %s', async (method, route) => {
    const response = await call('alice', method, route, {
      params: { id: String(ids.project) },
      ...(method === 'GET' ? {} : { body: {} }),
    })
    expect(response.status).toBe(403)
    expect((await json(response)).error).toMatch(/agent keys may not/)
    expect(gateway.call).not.toHaveBeenCalled()
    expect(command.runOpenClaw).not.toHaveBeenCalled()
  })

  it('leaves human and global-key callers alone', async () => {
    for (const route of ['gateways', 'pipelines/run', 'chat/session-prefs']) {
      expect((await call('global', 'GET', route)).status, route).toBe(200)
    }
  })
})

describe('agent identity', () => {
  it.each([
    ['session_key', 'agent:bob:main'],
    ['config', { openclawId: 'bob' }],
    ['runtime_type', 'claude'],
  ])('an agent cannot change its own %s', async (field, value) => {
    const response = await call('alice', 'PUT', 'agents', { body: { name: 'alice', [field]: value } })
    expect(response.status).toBe(403)
    expect(getDatabase().prepare('SELECT session_key, config, runtime_type FROM agents WHERE id = ?').get(ids.alice))
      .toEqual({ session_key: 'agent:alice:main', config: '{}', runtime_type: null })
  })

  it('PUT agents/[id] refuses the same fields', async () => {
    for (const body of [{ gateway_config: { sandbox: { mode: 'off' } } }, { config: {} }, { session_key: 'agent:bob:main' }]) {
      expect((await call('alice', 'PUT', 'agents/[id]', { params: { id: 'alice' }, body })).status).toBe(403)
    }
  })

  it('does not mistake an agent named like a number for its own id', async () => {
    const db = getDatabase()
    const name = String(ids.alice)
    db.prepare("INSERT INTO agents (name, role, status, workspace_id) VALUES (?, 'coder', 'idle', 1)").run(name)
    try {
      expect((await call('alice', 'PUT', 'agents', { body: { name, status: 'busy' } })).status).toBe(403)
      expect((await call('alice', 'POST', 'connect', { body: { tool_name: 'cli', agent_name: name } })).status).toBe(403)
      expect((await call('alice', 'POST', 'agents/register', { body: { name, role: 'coder' } })).status).toBe(403)
    } finally {
      db.prepare('DELETE FROM agents WHERE name = ?').run(name)
    }
  })

  it('an agent can still report its status', async () => {
    const response = await call('alice', 'PUT', 'agents', { body: { name: 'alice', status: 'busy' } })
    expect(response.status).toBe(200)
  })
})

describe('tasks', () => {
  it('refuses dispatch settings on create, and creating finished tasks', async () => {
    for (const metadata of [{ dispatchAllowedTools: ['Bash'] }, { target_session: 'agent:bob:main' }, { dispatch_cwd: '/' }]) {
      expect((await call('alice', 'POST', 'tasks', { body: { title: 't', metadata } })).status).toBe(403)
    }
    expect((await call('alice', 'POST', 'tasks', { body: { title: 't', status: 'done' } })).status).toBe(403)
    expect((await call('alice', 'POST', 'tasks', { body: { title: 't', assigned_to: 'alice' } })).status).toBe(201)
    expect((await call('global', 'POST', 'tasks', { body: { title: 'g', metadata: { target_session: 's' } } })).status).toBe(201)
  })

  it('keeps operator dispatch limits when the agent updates metadata', async () => {
    const put = (metadata: unknown) => call('alice', 'PUT', 'tasks/[id]', {
      params: { id: String(ids.aliceTask) }, body: { metadata },
    })
    const stored = () => JSON.parse(
      (getDatabase().prepare('SELECT metadata FROM tasks WHERE id = ?').get(ids.aliceTask) as { metadata: string }).metadata,
    )
    expect((await put({ dispatchMaxBudgetUsd: 100 })).status).toBe(403)
    expect((await put({ dispatchMaxBudgetUsd: 1, note: 'unchanged limit' })).status).toBe(200)
    expect((await put({ note: 'limit left out' })).status).toBe(200)
    expect(stored()).toEqual({ dispatchMaxBudgetUsd: 1, note: 'limit left out' })
  })

  it('cannot hand a task with dispatch settings to another agent', async () => {
    const reassign = (key: Key, id: number) =>
      call(key, 'PUT', 'tasks/[id]', { params: { id: String(id) }, body: { assigned_to: 'bob', description: 'alice prompt' } })
    expect((await reassign('alice', ids.aliceTask)).status).toBe(403)
    getDatabase().prepare("UPDATE tasks SET metadata = '{}' WHERE id = ?").run(ids.aliceTask)
    expect((await reassign('alice', ids.aliceTask)).status).toBe(200)
  })

  it('reports outcomes for its own tasks only', async () => {
    getDatabase().prepare("UPDATE tasks SET status = 'done', outcome = 'failed', error_message = assigned_to || ' error', completed_at = unixepoch()").run()
    const own = await json(await call('alice', 'GET', 'tasks/outcomes'))
    expect(Object.keys(own.by_agent)).toEqual(['alice'])
    expect(JSON.stringify(own)).not.toContain('bob')
    expect(Object.keys((await json(await call('global', 'GET', 'tasks/outcomes'))).by_agent).sort()).toEqual(['alice', 'bob'])
  })

  it('rejects a bulk update that includes another agent’s task, without partial writes', async () => {
    const response = await call('alice', 'PUT', 'tasks', {
      body: { tasks: [{ id: ids.aliceTask, status: 'review' }, { id: ids.bobTask, status: 'review' }] },
    })
    expect(response.status).toBe(403)
    expect(getDatabase().prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'in_progress'").get()).toEqual({ n: 2 })
  })

  it('hides other agents’ tasks in project, search, branch and review reads', async () => {
    const project = await json(await call('alice', 'GET', 'projects/[id]/tasks', { params: { id: String(ids.project) } }))
    expect(project.tasks.map((t: any) => t.assigned_to)).toEqual(['alice'])
    const search = await json(await call('alice', 'GET', 'search', { path: 'search?q=work' }))
    expect(JSON.stringify(search.results)).not.toContain('bob')
    expect((await call('alice', 'GET', 'tasks/[id]/branch', { params: { id: String(ids.bobTask) } })).status).toBe(403)
    expect((await call('alice', 'GET', 'quality-review', { path: `quality-review?taskId=${ids.bobTask}` })).status).toBe(403)
    expect((await call('alice', 'GET', 'quality-review', { path: `quality-review?taskId=${ids.aliceTask}` })).status).toBe(200)

    const all = await json(await call('global', 'GET', 'projects/[id]/tasks', { params: { id: String(ids.project) } }))
    expect(all.tasks).toHaveLength(2)
  })
})

describe('messages, notifications and activity', () => {
  beforeEach(() => {
    const db = getDatabase()
    const message = db.prepare(`
      INSERT INTO messages (id, conversation_id, from_agent, to_agent, content, message_type, workspace_id) VALUES (?, 'c1', ?, ?, ?, 'text', 1)
    `)
    message.run(1, 'human', 'alice', 'for alice')
    message.run(2, 'human', 'bob', 'bob secret')
    const note = db.prepare(`
      INSERT INTO notifications (id, recipient, type, title, message, workspace_id) VALUES (?, ?, 'x', 't', 'm', 1)
    `)
    note.run(1, 'alice')
    note.run(2, 'bob')
    const activity = db.prepare(`
      INSERT INTO activities (type, entity_type, entity_id, actor, description, workspace_id) VALUES ('x', 'agent', 1, ?, ?, 1)
    `)
    activity.run('alice', 'alice did it')
    activity.run('bob', 'bob secret act')
  })

  it('reads only its own messages', async () => {
    const list = await json(await call('alice', 'GET', 'chat/messages'))
    expect(list.messages.map((m: any) => m.id)).toEqual([1])
    expect(list.total).toBe(1)
    expect((await call('alice', 'GET', 'chat/messages/[id]', { params: { id: '1' } })).status).toBe(200)
    expect((await call('alice', 'GET', 'chat/messages/[id]', { params: { id: '2' } })).status).toBe(403)
    expect((await call('alice', 'PATCH', 'chat/messages/[id]', { params: { id: '2' }, body: { read: true } })).status).toBe(403)
    const conversations = await json(await call('alice', 'GET', 'chat/conversations', { path: 'chat/conversations?agent=bob' }))
    expect(conversations.conversations).toHaveLength(1)
    expect(conversations.conversations[0]).toMatchObject({ message_count: 1, last_message: { id: 1 } })
    expect((await json(await call('global', 'GET', 'chat/messages'))).total).toBe(2)
  })

  it('always sends as itself and cannot choose or learn a session', async () => {
    const response = await call('alice', 'POST', 'chat/messages', {
      body: { from: 'coordinator', to: 'bob', content: 'hello', forward: true, sessionKey: 'agent:victim:main' },
    })
    expect(response.status).toBe(201)
    const body = await json(response)
    expect(body.message.from_agent).toBe('alice')
    expect(gateway.call).toHaveBeenCalledWith('chat.send', expect.objectContaining({ sessionKey: 'agent:bob:main' }), expect.anything())
    expect(JSON.stringify(body)).not.toContain('agent:bob:main')
  })

  it('reads and marks only its own notifications', async () => {
    expect((await call('alice', 'GET', 'notifications', { path: 'notifications?recipient=alice' })).status).toBe(200)
    expect((await call('alice', 'GET', 'notifications', { path: 'notifications?recipient=bob' })).status).toBe(403)
    expect((await call('alice', 'PUT', 'notifications', { body: { recipient: 'bob', markAllRead: true } })).status).toBe(403)
    expect((await call('alice', 'POST', 'notifications', { body: { agent: 'bob', action: 'mark-delivered' } })).status).toBe(403)
    expect((await json(await call('alice', 'PUT', 'notifications', { body: { ids: [1, 2] } }))).markedAsRead).toBe(1)
  })

  it('reads only its own activity', async () => {
    const list = await json(await call('alice', 'GET', 'activities', { path: 'activities?actor=bob' }))
    expect(list.activities.map((a: any) => a.actor)).toEqual(['alice'])
    const stats = await json(await call('alice', 'GET', 'activities', { path: 'activities?stats=1' }))
    expect(stats.topActors.map((a: any) => a.actor)).toEqual(['alice'])
  })
})

describe('usage, hooks and connections', () => {
  it('reports and reads usage only under its own name', async () => {
    const usage = { model: 'm', inputTokens: 1, outputTokens: 1, taskId: ids.bobTask }
    for (const sessionId of ['bob:cli', 'alice:cli']) {
      expect((await call('alice', 'POST', 'tokens', { body: { ...usage, sessionId } })).status).toBeLessThan(300)
    }
    expect(getDatabase().prepare('SELECT session_id, agent_name, task_id FROM token_usage ORDER BY id').all()).toEqual([
      { session_id: 'alice:bob:cli', agent_name: 'alice', task_id: null },
      { session_id: 'alice:cli', agent_name: 'alice', task_id: null },
    ])
    expect((await call('global', 'POST', 'tokens', { body: { ...usage, sessionId: 'bob:cli' } })).status).toBeLessThan(300)

    const byAgent = await json(await call('alice', 'GET', 'tokens/by-agent'))
    expect(byAgent.agents.map((a: any) => a.agent)).toEqual(['alice'])
    expect(byAgent.summary.agent_count).toBe(1)
    const stats = await json(await call('alice', 'GET', 'tokens', { path: 'tokens?action=stats' }))
    expect(Object.keys(stats.agents)).toEqual(['alice'])
  })

  it('heartbeat keeps other agents’ activity and tasks out', async () => {
    const db = getDatabase()
    const activity = db.prepare(`
      INSERT INTO activities (type, entity_type, entity_id, actor, description, workspace_id) VALUES ('task_created', 'task', ?, 'x', ?, 1)
    `)
    activity.run(ids.bobTask, 'Created task: rotate alice creds')
    activity.run(ids.aliceTask, 'Created task: alice own')
    const response = await call('alice', 'POST', 'agents/[id]/heartbeat', {
      params: { id: 'alice' },
      body: { token_usage: { model: 'm', inputTokens: 1, outputTokens: 1, taskId: ids.bobTask } },
    })
    const text = await response.text()
    expect(text).toContain('alice own')
    expect(text).not.toContain('rotate alice creds')
    expect(db.prepare('SELECT task_id FROM token_usage').all()).toEqual([{ task_id: null }])
  })

  it('cannot set another agent’s status through the Hermes hook', async () => {
    await call('viewer', 'POST', 'hermes/events', { body: { event: 'agent:start', agent_name: 'bob' } })
    expect(getDatabase().prepare('SELECT status FROM agents WHERE id = ?').get(ids.bob)).toEqual({ status: 'idle' })
    expect(getDatabase().prepare('SELECT status FROM agents WHERE id = ?').get(ids.alice)).toEqual({ status: 'online' })
  })

  it('cannot open, close or refresh another agent’s connection', async () => {
    const db = getDatabase()
    db.prepare(`
      INSERT INTO direct_connections (agent_id, tool_name, connection_id, status, last_heartbeat, workspace_id)
      VALUES (?, 'cli', 'bob-conn', 'connected', 1, 1)
    `).run(ids.bob)
    const connection = () => db.prepare("SELECT status, last_heartbeat FROM direct_connections WHERE connection_id = 'bob-conn'").get()
    expect((await call('alice', 'POST', 'connect', { body: { tool_name: 'cli', agent_name: 'bob' } })).status).toBe(403)
    expect((await call('alice', 'DELETE', 'connect', { body: { connection_id: 'bob-conn' } })).status).toBe(403)
    await call('alice', 'POST', 'agents/[id]/heartbeat', { params: { id: 'alice' }, body: { connection_id: 'bob-conn' } })
    expect(connection()).toEqual({ status: 'connected', last_heartbeat: 1 })
  })
})

describe('sessions, adapters and host details', () => {
  const other = 'agent:bob:main'
  const own = 'agent:alice:main'

  it('controls only its own gateway session', async () => {
    const attempt = async (sessionKey: string) => [
      (await call('alice', 'POST', 'sessions', { path: 'sessions?action=set-label', body: { sessionKey, label: 'x' } })).status,
      (await call('alice', 'DELETE', 'sessions', { body: { sessionKey } })).status,
    ]
    const control = async (id: string) =>
      (await call('alice', 'POST', 'sessions/[id]/control', { params: { id }, body: { action: 'pause' } })).status
    expect(await attempt(other)).toEqual([403, 403])
    expect(await control('bob-session')).toBe(403)
    expect(gateway.call).not.toHaveBeenCalled()
    expect(await attempt(own)).toEqual([200, 200])

    const setKey = getDatabase().prepare('UPDATE agents SET session_key = ? WHERE id = ?')
    setKey.run('alice-session', ids.alice)
    try {
      expect(await control('alice-session')).toBe(200)
    } finally {
      setKey.run(own, ids.alice)
    }
  })

  it('lists and reads only its own gateway sessions', async () => {
    for (const agent of ['alice', 'bob']) {
      const dir = join(dataDir, 'openclaw/agents', agent, 'sessions')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'sessions.json'), JSON.stringify({
        [`agent:${agent}:main`]: { sessionId: `sid-${agent}`, updatedAt: Date.now() },
      }))
      writeFileSync(join(dir, `sid-${agent}.jsonl`), `${JSON.stringify({
        type: 'message', timestamp: new Date().toISOString(), message: { role: 'user', content: `${agent}-transcript` },
      })}\n`)
    }
    const { invalidateSessionCache } = (await import('@/lib/sessions')) as { invalidateSessionCache?: () => void }
    invalidateSessionCache?.()
    const list = JSON.stringify(await json(await call('alice', 'GET', 'sessions')))
    expect(list).toContain('alice')
    expect(list).not.toContain('bob')
    expect(JSON.stringify(await json(await call('global', 'GET', 'sessions')))).toContain('bob')

    const transcript = (key: Key, session: string) =>
      call(key, 'GET', 'sessions/transcript/gateway', { path: `sessions/transcript/gateway?key=${encodeURIComponent(session)}` })
    expect((await transcript('alice', other)).status).toBe(403)
    expect((await transcript('alice', own)).status).toBe(200)
    const aggregate = await (await call('alice', 'GET', 'sessions/transcript/aggregate')).text()
    expect(aggregate).not.toContain('bob-transcript')
    expect(await (await call('global', 'GET', 'sessions/transcript/aggregate')).text()).toContain('bob-transcript')
  })

  it('acts through adapters only as itself', async () => {
    const act = (payload: unknown, action = 'assignments') =>
      call('alice', 'POST', 'adapters', { body: { framework: 'generic', action, payload } })
    expect((await act({ agentId: 'bob' })).status).toBe(403)
    expect((await act({ agentId: 'alice', name: 'bob' }, 'register')).status).toBe(403)
    expect((await act({ agentId: 'alice', taskId: String(ids.bobTask), progress: 1 }, 'report')).status).toBe(403)
    expect((await act({ agentId: 'alice' })).status).toBe(200)
  })

  it('never receives the shared gateway token or host command lines', async () => {
    await call('global', 'GET', 'gateways')
    const db = getDatabase()
    db.prepare('DELETE FROM gateways').run()
    const id = Number(db.prepare("INSERT INTO gateways (name, host, port, token, is_primary) VALUES ('g', '127.0.0.1', 1, 'gw-secret', 0)").run().lastInsertRowid)
    const connect = async (key: Key) => (await call(key, 'POST', 'gateways/connect', { body: { id } })).text()
    expect(await connect('alice')).not.toContain('gw-secret')
    expect(await connect('global')).toContain('gw-secret')

    command.runCommand.mockImplementation(async (...args: unknown[]) => ({
      stdout: args[0] === 'ps' ? '77 openclaw openclaw --token cli-secret\n' : '', stderr: '', code: 0,
    }))
    const status = async (key: Key) => (await call(key, 'GET', 'status', { path: 'status?action=overview' })).text()
    expect(await status('viewer')).not.toContain('cli-secret')
    expect(await status('global')).toContain('cli-secret')
  })
})

describe('key material and strict workspaces', () => {
  it('keeps the global key hash out of the settings API', async () => {
    const db = getDatabase()
    const put = await call('global', 'PUT', 'settings', { body: { settings: { 'security.api_key_hash': 'x' } } })
    expect(put.status).toBe(403)
    expect((await call('global', 'DELETE', 'settings', { body: { key: 'security.api_key_hash' } })).status).toBe(403)
    db.prepare("INSERT INTO settings (key, value, category) VALUES ('security.api_key_hash', ?, 'security')").run(hashApiKey(KEYS.global))
    try {
      expect(JSON.stringify(await json(await call('global', 'GET', 'settings')))).not.toContain('api_key_hash')
    } finally {
      db.prepare("DELETE FROM settings WHERE key = 'security.api_key_hash'").run()
    }
  })

  it('denies host-wide administration to a strict workspace, including lifting its own isolation', async () => {
    const db = getDatabase()
    db.prepare("UPDATE workspaces SET isolation = 'strict' WHERE id = 1").run()
    try {
      for (const [method, route] of [
        ['GET', 'settings'], ['PUT', 'settings'], ['POST', 'tokens/rotate'], ['GET', 'super/tenants'], ['POST', 'super/os-users'],
        ['GET', 'docs/tree'], ['GET', 'skills'], ['GET', 'exec-approvals'], ['GET', 'channels'], ['GET', 'security-scan'],
        ['POST', 'workspaces'], ['GET', 'auth/access-requests'], ['POST', 'auth/access-requests'], ['GET', 'status'],
      ]) {
        const response = await call('global', method, route, method === 'GET' ? { path: `${route}?action=gateway` } : { body: {} })
        expect(response.status, `${method} ${route}`).toBe(403)
      }
      const lift = await call('global', 'PUT', 'workspaces/[id]', { params: { id: '1' }, body: { name: 'Default', isolation: 'shared' } })
      expect(lift.status).toBe(403)
      const rename = await call('global', 'PUT', 'workspaces/[id]', { params: { id: '1' }, body: { name: 'Renamed' } })
      expect(rename.status).toBe(200)
      expect(db.prepare('SELECT name, isolation FROM workspaces WHERE id = 1').get()).toEqual({ name: 'Renamed', isolation: 'strict' })
    } finally {
      db.prepare("UPDATE workspaces SET isolation = 'shared' WHERE id = 1").run()
    }
  })
})

describe('proxy header authentication', () => {
  const PROXY = { MC_PROXY_AUTH_HEADER: 'x-user' }
  const probe = (headers: Record<string, string>) =>
    call('global', 'GET', 'auth/me', { headers: { 'x-api-key': '', 'x-user': 'root', 'x-real-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1', ...headers } })

  beforeAll(() => {
    getDatabase().prepare(`
      INSERT INTO users (username, display_name, password_hash, role, workspace_id) VALUES ('root', 'root', 'x', 'admin', 1)
    `).run()
  })

  it('ignores forged client IPs and requires the proxy secret', async () => {
    Object.assign(process.env, PROXY)
    try {
      expect((await probe({})).status).toBe(401)
      process.env.MC_PROXY_HEADER_SECRET = 'proxy-secret'
      expect((await probe({})).status).toBe(401)
      expect((await probe({ 'x-mission-control-proxy-secret': 'wrong' })).status).toBe(401)
      const ok = await probe({ 'x-mission-control-proxy-secret': 'proxy-secret' })
      expect(ok.status).toBe(200)
      expect((await json(ok)).user.username).toBe('root')
    } finally {
      for (const name of [...Object.keys(PROXY), 'MC_PROXY_HEADER_SECRET']) delete process.env[name]
    }
  })
})
