// @vitest-environment node
import { beforeAll, afterAll, it, expect, vi } from 'vitest'
import { NextRequest } from 'next/server'
import Database from 'better-sqlite3'
import { WebSocketServer } from 'ws'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { runMigrations } from '../migrations'

const f = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  config: {
    gatewayHost: '127.0.0.1',
    gatewayPort: 0,
    openclawStateDir: '',
    coordinatorAgent: '',
    gnap: { enabled: false },
  },
}))
vi.mock('@/lib/auth', () => ({ requireRole: () => ({ user: f.user }) }))
vi.mock('@/lib/config', () => ({ config: f.config }))
vi.mock('@/lib/gateway-runtime', () => ({ getDetectedGatewayToken: () => undefined }))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null, execApprovalLimiter: () => null }))
vi.mock('@/lib/db', () => ({
  getDatabase: () => db,
  db_helpers: { logActivity: vi.fn(), ensureTaskSubscription: vi.fn(), createNotification: vi.fn() },
}))
vi.mock('@/lib/task-dispatch', () => ({}))
vi.mock('@/lib/gnap-sync', () => ({}))
vi.mock('@/lib/github-sync-engine', () => ({}))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/lib/mentions', () => ({ resolveMentionRecipients: () => ({ recipients: [], unresolved: [] }) }))
import { GET, POST } from '@/app/api/chat/threads/route'
import { POST as createTask } from '@/app/api/tasks/route'
import { GET as legacy, POST as legacySend } from '@/app/api/chat/messages/route'
const db = new Database(':memory:')
const dir = mkdtempSync(join(tmpdir(), 'mc-route-'))
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
const sent: string[] = []
const human = {
  id: 1,
  tenant_id: 1,
  username: 'operator',
  authenticatedByProxy: true,
  role: 'operator',
  workspace_id: 1,
}
function post(body: unknown, handler = POST) {
  return handler(new NextRequest('http://fixture/', { method: 'POST', body: JSON.stringify(body) }))
}
beforeAll(async () => {
  runMigrations(db)
  db.exec(
    "INSERT INTO agents(name,role,workspace_id,session_key) VALUES('Synthetic','test',1,'agent:synthetic:main')",
  )
  if (!server.address()) await new Promise<void>((r) => server.once('listening', r))
  f.config.openclawStateDir = join(dir, 'dashboard')
  mkdirSync(f.config.openclawStateDir)
  mkdirSync(join(dir, 'thread', 'agents', 'synthetic', 'sessions'), { recursive: true })
  vi.stubEnv('MC_THREAD_GATEWAY_STATE_DIR', join(dir, 'thread'))
  writeFileSync(
    join(dir, 'thread', 'openclaw.json'),
    JSON.stringify({
      gateway: {
        port: (server.address() as { port: number }).port,
        bind: 'loopback',
        auth: { mode: 'token', token: 'fixture' },
      },
    }),
  )
  server.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'test' } }))
    ws.on('message', (raw) => {
      const { id, method, params } = JSON.parse(raw.toString())
      const result = method === 'connect' ? { protocol: 3 } : { status: 'started', runId: 'R' }
      ws.send(JSON.stringify({ type: 'res', id, ok: true, result }))
      if (method !== 'chat.send') return
      sent.push(params.sessionKey)
      for (const [seq, state, text] of [
        [1, 'delta', 'first'],
        [2, 'final', 'answer'],
      ]) {
        ws.send(
          JSON.stringify({
            type: 'event',
            event: 'chat',
            payload: {
              sessionKey: params.sessionKey,
              runId: 'R',
              seq,
              state,
              message: { content: [{ type: 'text', text }] },
            },
          }),
        )
      }
    })
  })
})
afterAll(() => {
  vi.unstubAllEnvs()
  db.close()
  server.close()
  rmSync(dir, { recursive: true })
})
it('round trips a scoped message through the actual RPC client once and links a single task', async () => {
  f.user = human
  const { id } = db.prepare("SELECT id FROM agents WHERE name='Synthetic'").get() as { id: number }
  const { thread } = await (await post({ action: 'open', agents: [id] })).json()
  expect(thread).toBeTruthy()
  const input = {
    action: 'send',
    thread,
    recipient: 'a' + id,
    body: 'test',
    destination: 'synthetic',
    gateway: true,
    nonce: randomUUID(),
  }
  expect((await post({ ...input, destination: 'old' })).status).toBe(403)
  expect(sent).toHaveLength(0)
  const [first, duplicate] = await Promise.all([post(input), post(input)])
  expect(first.status).toBe(200)
  expect(duplicate.status).toBe(200)
  expect(sent).toEqual(['agent:synthetic:mc-thread:1:' + thread])
  const read = () => GET(new NextRequest('http://fixture/?thread=' + thread))
  const { rows } = await read().json()
  expect(rows).toMatchObject([{ reply: 'answer', state: 'replied' }])
  const receipt = () =>
    GET(new NextRequest('http://fixture/?thread=' + thread + '&nonce=' + input.nonce)).json()
  expect((await receipt()).receipt).toBe(rows[0].id)
  const task = { title: 'Synthetic task', chat_turn_id: rows[0].id }
  f.user = { ...human, id: 2 }
  expect(read().status).toBe(403)
  expect((await post(task, createTask)).status).toBe(403)
  f.user = { ...human, id: -1, agent_id: id, agent_name: 'Synthetic', authenticatedByProxy: false }
  for (const role of ['operator', 'admin']) {
    f.user = { ...f.user, role }
    expect((await receipt()).receipt).toBeUndefined()
    expect((await read().json()).destinations).toEqual({})
    expect((await post({ action: 'open', agents: [id] })).status).toBe(403)
    expect((await post({ action: 'approve', thread, id: rows[0].id, seq: rows[0].seq })).status).toBe(403)
  }
  expect(
    (await post({ ...input, parent: rows[0].id, recipient: 'u1', gateway: false, nonce: randomUUID() }))
      .status,
  ).toBe(200)
  f.user = human
  const results = await Promise.all([post(task, createTask), post(task, createTask)])
  expect(results.map((r) => r.status).sort()).toEqual([200, 201])
  expect(db.prepare('SELECT count(*) n FROM tasks WHERE title=?').get(task.title)).toEqual({ n: 1 })
  expect((await read().json()).rows[0].task).toBeTruthy()
  // Even a stale destination cannot opt an inbox-only send into forwarding.
  const local = await post({ ...input, gateway: false, nonce: randomUUID() })
  expect(local.status).toBe(200)
  expect((await read().json()).rows.at(-1)).toMatchObject({ state: 'saved' })
  expect(sent).toHaveLength(1)
})
it('paginates old workspace history from the newest message without losing the first row', async () => {
  f.user = human
  for (let i = 1; i <= 101; i++)
    db.prepare(
      "INSERT INTO messages(workspace_id,conversation_id,from_agent,content) VALUES(1,'old','test',?)",
    ).run(String(i))
  const read = async (extra = '') =>
    (await legacy(new NextRequest('http://fixture/?conversation_id=old&latest=1&limit=100' + extra))).json()
  const { messages } = await read()
  expect(messages[99].content).toBe('101')
  expect((await read('&before=' + messages[0].id)).messages).toMatchObject([{ content: '1' }])
})

it('binds original send IDs to the legacy operator, conversation and workspace', async () => {
  f.user = human
  const nonce = randomUUID()
  const input = { nonce, conversation_id: 'sample', content: 'synthetic only', forward: false }
  const first = await post(input, legacySend)
  expect(first.status).toBe(201)
  const { message } = await first.json()
  expect((await post(input, legacySend)).status).toBe(409)
  const receipt = async (conversation = 'sample') =>
    (
      await (
        await legacy(new NextRequest('http://fixture/?conversation_id=' + conversation + '&nonce=' + nonce))
      ).json()
    ).receipt
  expect(await receipt()).toBe(message.id)
  expect(await receipt('elsewhere')).toBeUndefined()
  f.user = { ...human, id: 2 }
  expect(await receipt()).toBeUndefined()
  f.user = { ...human, workspace_id: 2 }
  expect(await receipt()).toBeUndefined()
  f.user = human
  expect(
    (
      await post(
        { ...input, to: 'Synthetic', nonce: randomUUID(), forward: true, expectedBinding: 'obsolete' },
        legacySend,
      )
    ).status,
  ).toBe(422)
})

it('rejects a stale handoff revision and records only one human decision', async () => {
  f.user = human
  const first = (db.prepare("SELECT id FROM agents WHERE name='Synthetic'").get() as { id: number }).id
  const second = Number(
    db.prepare("INSERT INTO agents(name,role,workspace_id) VALUES('Second','test',1)").run().lastInsertRowid,
  )
  const { thread } = await (await post({ action: 'open', agents: [first, second] })).json()
  const { id: parent } = await (
    await post({
      action: 'send',
      thread,
      recipient: 'a' + first,
      body: 'review',
      gateway: false,
      nonce: randomUUID(),
    })
  ).json()
  f.user = { ...human, id: -first, agent_id: first, agent_name: 'Synthetic', authenticatedByProxy: false }
  const { id } = await (
    await post({
      action: 'send',
      thread,
      recipient: 'a' + second,
      body: 'handoff',
      gateway: true,
      parent,
      nonce: randomUUID(),
    })
  ).json()
  f.user = human
  const read = async () => (await GET(new NextRequest('http://fixture/?thread=' + thread)).json()).rows.at(-1)
  const turn = await read()
  const pending = (extra = '') => GET(new NextRequest('http://fixture/?decisions=1' + extra))
  expect(await pending().json()).toEqual({
    workspace_id: 1,
    more: false,
    decisions: [
      {
        thread,
        turn: id,
        state: 'approval',
        created: turn.created,
        expires: turn.created + 86400,
      },
    ],
  })
  expect((await pending('&before=' + id).json()).decisions).toEqual([])
  f.user = { ...human, id: 2 }
  expect((await pending().json()).decisions).toEqual([])
  f.user = { ...human, workspace_id: 2 }
  expect((await pending().json()).decisions).toEqual([])
  f.user = { ...human, id: -first, agent_id: first, agent_name: 'Synthetic', authenticatedByProxy: false }
  expect(pending().status).toBe(403)
  f.user = human
  const decline = { action: 'deny', thread, id, seq: turn.seq }
  db.prepare('UPDATE chat_turns SET tools=1 WHERE id=?').run(id)
  expect((await post(decline)).status).toBe(403)
  const current = { ...decline, seq: (await read()).seq }
  const result = await Promise.all([post(current), post(current)])
  expect(result.map((r) => r.status).sort()).toEqual([200, 403])
  expect((await pending().json()).decisions).toEqual([])
  expect(await read()).toMatchObject({
    state: 'denied',
    decided_by: human.id,
    decided_at: expect.any(Number),
  })
})

it('validates the reviewed reference in the send transaction after preview', async () => {
  f.user = human
  const { projectKnowledge } = await import('../project-knowledge')
  db.exec(
    "INSERT OR IGNORE INTO projects (id,workspace_id,name,slug,ticket_prefix) VALUES (1,1,'Alpha','alpha','AL')",
  )
  const created = projectKnowledge(db, human, {
    action: 'create',
    projectId: 1,
    kind: 'guidance',
    title: 'Check',
    body: 'Synthetic only',
    source: 'Fixture',
  })
  if (!created.id || !created.version) throw new Error('Missing fixture')
  const reference = { projectId: 1, id: created.id, version: created.version }
  projectKnowledge(db, human, { ...reference, action: 'review' })
  const result = projectKnowledge(db, human, { projectId: 1, action: 'handoff', selection: [created] })
  if (!result.context) throw new Error('Missing preview')
  const first = (db.prepare("SELECT id FROM agents WHERE name='Synthetic'").get() as { id: number }).id
  const { thread } = await (await post({ action: 'open', agents: [first] })).json()
  const send = {
    action: 'send',
    thread,
    recipient: 'a' + first,
    gateway: false,
    reference,
    nonce: randomUUID(),
    body: 'Check\n\n' + result.context,
  }
  const count = () => db.prepare('SELECT count(*) n FROM chat_turns WHERE thread=?').get(thread)
  expect((await post(send)).status).toBe(200)
  const before = count()
  expect((await post({ ...send, nonce: randomUUID(), body: 'changed text' })).status).toBe(403)
  expect(
    (await post({ ...send, nonce: randomUUID(), reference: { ...reference, projectId: 2 } })).status,
  ).toBe(403)
  projectKnowledge(db, human, { ...reference, action: 'delete' })
  expect((await post({ ...send, nonce: randomUUID() })).status).toBe(403)
  expect(count()).toEqual(before)
})
