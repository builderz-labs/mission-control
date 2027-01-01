// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { User } from '../auth'
import {
  installThreads,
  openThread,
  save,
  history,
  inbox,
  seen,
  decide,
  recover,
  taskSource,
} from '../thread-store'
import { deliver } from '../thread-delivery'
import { callOpenClawGateway } from '../openclaw-gateway'
vi.mock('../config', () => ({
  config: {
    gatewayPort: 18789,
    get openclawStateDir() {
      return join(dir, 'dashboard')
    },
  },
}))
vi.mock('../gateway-runtime', () => ({ getDetectedGatewayToken: () => 'dashboard' }))
vi.mock('../openclaw-gateway', () => ({ callOpenClawGateway: vi.fn() }))
vi.mock('../workspace-isolation', () => ({ resolveSharedRuntimeWorkspaceId: () => 1 }))
const human = { id: 1, sessionId: 1, workspace_id: 1 } as unknown as User
const bot = (id: number) => ({ id: -id, agent_id: id, workspace_id: 1 }) as User
let dir: string, db: Database.Database, thread: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-thread-'))
  mkdirSync(join(dir, 'dashboard'))
  for (const name of ['atlas', 'mira'])
    mkdirSync(join(dir, 'thread', 'agents', name, 'sessions'), { recursive: true })
  vi.stubEnv('MC_THREAD_GATEWAY_STATE_DIR', join(dir, 'thread'))
  configure(63218)
  db = new Database(join(dir, 'test.db'))
  db.exec(
    "CREATE TABLE agents(id INTEGER,workspace_id INTEGER,session_key TEXT,runtime_type TEXT); INSERT INTO agents VALUES(1,1,'agent:atlas:main','openclaw'),(2,1,NULL,NULL),(3,2,'other',NULL)",
  )
  installThreads(db)
  thread = openThread(db, human, [1, 2])
  vi.resetAllMocks()
})
afterEach(() => {
  vi.unstubAllEnvs()
  db.close()
  rmSync(dir, { recursive: true })
})
function configure(port: number, token = 'fixture') {
  writeFileSync(
    join(dir, 'thread', 'openclaw.json'),
    JSON.stringify({ gateway: { port, bind: 'loopback', auth: { mode: 'token', token } } }),
  )
}
function send(n: number, gateway = false, recipient = 'a1') {
  return save(db, human, { thread, recipient, nonce: String(n), body: 'hello', gateway })
}
describe('scoped chat', () => {
  it('does not deliver through the dashboard listener', async () => {
    configure(18789)
    send(1, true)
    await deliver(db, 1, 1)
    expect(callOpenClawGateway).not.toHaveBeenCalled()
    expect(history(db, human, thread).rows).toMatchObject([{ state: 'unsupported' }])
  })
  it('refuses reused authentication, shared state and missing isolation', async () => {
    configure(63218, 'dashboard')
    send(1, true)
    await deliver(db, 1, 1)
    configure(63218)
    symlinkSync(join(dir, 'dashboard'), join(dir, 'alias'))
    vi.stubEnv('MC_THREAD_GATEWAY_STATE_DIR', join(dir, 'alias'))
    send(2, true)
    await deliver(db, 1, 2)
    vi.stubEnv('MC_THREAD_GATEWAY_STATE_DIR', undefined)
    send(3, true)
    await deliver(db, 1, 3)
    expect(callOpenClawGateway).not.toHaveBeenCalled()
  })
  it('recovers abandoned sends without retrying uncertain delivery', () => {
    send(1, true)
    send(2, true)
    db.exec("UPDATE chat_turns SET lease=0;UPDATE chat_turns SET state='sending' WHERE id=2")
    db.close()
    db = new Database(join(dir, 'test.db'))
    recover(db, human, thread)
    expect(history(db, human, thread).rows).toMatchObject([{ state: 'offline' }, { state: 'unknown' }])
    expect(() => decide(db, human, thread, 2, 'retry')).toThrow()
    decide(db, human, thread, 1, 'retry')
  })
  it('allows one bounded handoff while the gateway run is active', () => {
    send(1, true)
    db.exec("UPDATE chat_turns SET state='streaming' WHERE id=1")
    const input = { thread, parent: 1, body: 'review', recipient: 'a2', nonce: 'request', gateway: true }
    save(db, bot(1), input)
    expect(() => save(db, bot(1), { ...input, nonce: 'other' })).toThrow()
    expect(history(db, human, thread).rows).toMatchObject([{ state: 'streaming' }, { state: 'approval' }])
  })
  it('resumes the latest 100, older page and changes after restart', () => {
    for (let i = 1; i <= 101; i++) send(i)
    const page = history(db, human, thread)
    expect(page.rows).toHaveLength(100)
    expect(page.rows[0]).toMatchObject({ id: 2 })
    expect(page.rows[99]).toMatchObject({ id: 101 })
    expect(history(db, human, thread, 2).rows).toMatchObject([{ id: 1 }])
    db.close()
    db = new Database(join(dir, 'test.db'))
    expect(send(101).fresh).toBe(false)
    send(102)
    expect(history(db, human, thread, undefined, page.cursor).rows).toMatchObject([{ id: 102 }])
    seen(
      db,
      bot(1),
      thread,
      Array.from({ length: 100 }, (_, i) => i + 2),
      page.cursor,
    )
    expect(inbox(db, bot(1))).toMatchObject([{ unread: 2 }])
    expect(history(db, bot(1), thread, 2).rows).toMatchObject([{ state: 'saved' }])
    seen(db, bot(1), thread, [1], page.cursor)
    expect(inbox(db, bot(1))).toMatchObject([{ unread: 1 }])
    expect(inbox(db, bot(2))).toMatchObject([{ unread: 102 }])
  })
  it('requires membership and a server-authenticated actor', () => {
    send(1)
    for (const user of [
      { ...human, id: 2 },
      { ...human, workspace_id: 2 },
      { ...human, id: 0 },
      { ...human, agent_name: 'fake' },
      bot(3),
    ]) {
      expect(() => history(db, user, thread)).toThrow()
      expect(() => taskSource(db, user, 1)).toThrow()
      expect(() => seen(db, user, thread, [1], 1)).toThrow()
    }
    expect(() => openThread(db, human, [3])).toThrow()
    expect(() => send(2, false, 'a3')).toThrow()
  })
  it('bounds handoffs and makes approval explicit and single-use', () => {
    send(1)
    const request = { thread, recipient: 'a2', nonce: 'request', body: 'approve', gateway: true, parent: 1 }
    save(db, bot(1), request)
    expect(() => decide(db, bot(1), thread, 2, 'approve')).toThrow()
    decide(db, human, thread, 2, 'approve')
    expect(() => decide(db, human, thread, 2, 'approve')).toThrow()
    expect(() => save(db, bot(2), { ...request, recipient: 'a1', parent: 2 })).toThrow()
    expect(vi.mocked(callOpenClawGateway)).not.toHaveBeenCalled()
  })
  it('allows only one additional local hop before returning to a human', () => {
    send(1)
    const request = { thread, recipient: 'a2', nonce: 'request', body: 'review', gateway: false, parent: 1 }
    save(db, bot(1), request)
    expect(() => save(db, bot(2), { ...request, recipient: 'a1', parent: 2 })).toThrow()
    save(db, bot(2), { ...request, recipient: 'u1', parent: 2 })
    expect(history(db, human, thread).rows).toMatchObject([
      { state: 'replied' },
      { state: 'replied' },
      { state: 'saved' },
    ])
  })
  it('keeps offline messages retryable without double sending', async () => {
    send(1, true, 'a2')
    await deliver(db, 1, 1)
    expect(history(db, human, thread).rows).toMatchObject([{ state: 'offline' }])
    db.exec("UPDATE agents SET session_key='agent:mira:main' WHERE id=2")
    decide(db, human, thread, 1, 'retry')
    vi.mocked(callOpenClawGateway).mockRejectedValue(new Error('timeout'))
    await deliver(db, 1, 1)
    await deliver(db, 1, 1)
    expect(callOpenClawGateway).toHaveBeenCalledTimes(1)
    expect(() => decide(db, human, thread, 1, 'retry')).toThrow()
    expect(history(db, human, thread).rows).toMatchObject([{ state: 'unknown' }])
  })
  it('streams only correlated snapshots and counts tool activity without arguments', async () => {
    send(1, true)
    vi.mocked(callOpenClawGateway).mockImplementation(async (_m, _p, _t, opts) => {
      const observe = opts!.observe!
      observe('response', { status: 'started', runId: 'R' })
      observe('chat', { runId: 'other', state: 'final', message: { content: 'unrelated' } })
      observe('agent', { runId: 'R', stream: 'tool', data: { phase: 'start', args: 'private' } })
      observe('chat', { runId: 'R', seq: 1, state: 'delta', message: { content: 'Hi' } })
      const page = history(db, human, thread)
      expect(page.rows).toMatchObject([{ state: 'streaming', reply: 'Hi', tools: 1 }])
      expect(observe('chat', { runId: 'R', seq: 2, state: 'final', message: { content: 'Hi there' } })).toBe(
        true,
      )
      return null
    })
    await deliver(db, 1, 1)
    expect(history(db, human, thread).rows).toMatchObject([{ state: 'replied', reply: 'Hi there' }])
    expect(JSON.stringify(history(db, human, thread))).not.toContain('private')
    expect(inbox(db, human)).toMatchObject([{ unread: 1 }])
  })
})

it('expires handoffs before approval even without a recovery poll', () => {
  save(db, human, { thread, recipient: 'a1', nonce: 'ask', body: 'review', gateway: false })
  save(db, bot(1), { thread, recipient: 'a2', nonce: 'handoff', body: 'review', gateway: true, parent: 1 })
  db.exec('UPDATE chat_turns SET created=unixepoch()-86400 WHERE id=2')
  expect(() => decide(db, human, thread, 2, 'approve')).toThrow()
  recover(db, human, thread)
  expect(history(db, human, thread).rows[1]).toMatchObject({
    state: 'expired',
    decided_by: null,
    decided_at: null,
  })
})
