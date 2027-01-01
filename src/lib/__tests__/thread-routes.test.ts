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
import { GET as legacy } from '@/app/api/chat/messages/route'
const db = new Database(':memory:')
const dir = mkdtempSync(join(tmpdir(), 'mc-route-'))
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
const sent: string[] = []
const human = { id: 1, username: 'operator', authenticatedByProxy: true, role: 'operator', workspace_id: 1 }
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
  const task = { title: 'Synthetic task', chat_turn_id: rows[0].id }
  f.user = { ...human, id: 2 }
  expect(read().status).toBe(403)
  expect((await post(task, createTask)).status).toBe(403)
  f.user = { ...human, id: -1, agent_id: id, agent_name: 'Synthetic', authenticatedByProxy: false }
  for (const role of ['operator', 'admin']) {
    f.user = { ...f.user, role }
    expect((await read().json()).destinations).toEqual({})
    expect((await post({ action: 'open', agents: [id] })).status).toBe(403)
    expect((await post({ action: 'approve', thread, id: rows[0].id })).status).toBe(403)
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
