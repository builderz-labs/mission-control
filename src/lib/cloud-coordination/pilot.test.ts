import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { coordinate, coordinationMigration, PilotError } from './pilot'

let db: Database.Database
const a = { id: 1, sessionId: 11, tenant_id: 1, workspace_id: 10 }
const b = { id: 2, sessionId: 22, tenant_id: 2, workspace_id: 20 }
const operator = { ...a, id: 3, sessionId: 33 }
const other = { ...a, sessionId: 44 }
const now = 1_800_000_000_000
const send = (user: typeof a, input: unknown, offset = 0) => coordinate(db, user, input, now + offset)
function review(user = a, offset = 0) {
  const value = send(user, { action: 'review' }, offset)
  if (!value || !value.devices) throw Error('Expected review')
  return value
}
const enable = { action: 'policy', enabled: true }
const request = { action: 'request' }
const approve = { action: 'approve', device: 1, generation: 1 }
const revoke = { action: 'revoke', device: 1 }
const sync = (...seqs: number[]) => ({
  action: 'sync', device: 1, events: seqs.map(seq => ({ seq, outcome: 'succeeded' })),
})

beforeEach(() => {
  db = new Database(':memory:')
  db.exec(`
    CREATE TABLE users(id, workspace_id, role, is_approved);
    CREATE TABLE user_sessions(id, user_id, workspace_id, tenant_id, expires_at);
    CREATE TABLE workspaces(id, tenant_id);
    CREATE TABLE tenants(id, status);
    INSERT INTO tenants VALUES (1,'active'),(2,'active');
    INSERT INTO users VALUES (1,10,'admin',1),(2,20,'admin',1),(3,10,'operator',1);
    INSERT INTO user_sessions VALUES (11,1,10,1,1900000000),(22,2,20,2,1900000000),
      (33,3,10,1,1900000000),(44,1,10,1,1900000000);
    INSERT INTO workspaces VALUES (10,1),(20,2);
  `)
  coordinationMigration.up(db)
  coordinationMigration.up(db)
})
afterEach(() => { db.close() })

it('isolates tenants, devices, approval and manual entitlement', () => {
  expect(() => send(a, request)).toThrow(PilotError)
  send(a, enable)
  expect(review(b).enabled).toBe(false)
  send(operator, request)
  send(operator, request)
  expect(() => send(operator, enable)).toThrow(PilotError)
  expect(() => send(operator, approve)).toThrow(PilotError)
  expect(() => send(operator, sync(1))).toThrow(PilotError)
  send(b, enable)
  send(b, request)
  for (const op of [approve, revoke, sync(1)]) expect(() => send(b, op)).toThrow(PilotError)
  expect(() => review({ ...a, tenant_id: 2 })).toThrow(PilotError)
  send(a, approve)
  send(a, request)
  expect(review(operator).devices).toHaveLength(1)
  expect(() => send(a, sync(1))).toThrow(PilotError)
  send(operator, sync(1))
  expect(review(b).devices.map(d => d.cursor)).toEqual([0])
  send(a, { ...enable, enabled: false })
  expect(() => send(operator, sync(2))).toThrow(PilotError)
  send(a, revoke)
  send(a, enable)
  expect(() => send(operator, request)).toThrow(PilotError)
  expect(() => send(a, approve)).toThrow(PilotError)
  expect(() => send(operator, sync(2))).toThrow(PilotError)
  expect(review().devices[0]).toMatchObject({ state: 'Revoked', cursor: 1, revoker: 1 })
})

it('rejects excess fields, stale authority and sibling sessions', () => {
  send(a, enable)
  send(a, request)
  send(a, approve)
  expect(() => send(other, sync(1))).toThrow(PilotError)
  expect(() => send(a, { ...sync(), tenant: 1 })).toThrow(PilotError)
  expect(() => send(a, { ...sync(), events: [{ seq: 1, outcome: 'failed', log: 'private' }] })).toThrow(PilotError)
  expect(() => send(a, sync(...Array(33).fill(1)))).toThrow(PilotError)
  expect(JSON.stringify(review())).not.toContain('session')
  db.exec('DELETE FROM user_sessions WHERE id=11')
  expect(() => send(a, sync())).toThrow(PilotError)
})

it('commits only contiguous evidence and recovers after an ambiguous acknowledgement', () => {
  send(a, enable)
  send(a, request)
  send(a, approve)
  send(a, sync(1, 2))
  const checkpoint = db.serialize()
  db.close()
  db = new Database(checkpoint)
  expect(() => send(a, sync(3, 5))).toThrow(/Missing/)
  expect(review().devices[0].cursor).toBe(2)
  expect(() => send(a, { ...sync(), events: [{ seq: 2, outcome: 'failed' }] })).toThrow(/Conflicting/)
  expect(review(a, 60_000).devices[0].state).toBe('Stale')
  expect(review(a, 300_000).devices[0].state).toBe('Offline')
  expect(send(a, sync(2, 3), 301_000)).toEqual({ cursor: 3 })
  send(a, { action: 'disconnect', device: 1 }, 302_000)
  expect(review(a, 302_000).devices[0].state).toBe('Offline')
  expect(send(a, sync(), 303_000)).toEqual({ cursor: 3 })
  const device = review(a, 303_000).devices[0]
  expect(device.state).toBe('Online')
  expect(device.events.map(e => e.seq)).toEqual([1, 2, 3])
})

it('measures a bounded synthetic review and rejects overflow', () => {
  send(a, enable)
  send(a, request)
  send(a, approve)
  const start = performance.now()
  for (let i = 0; i < 1000; i += 25) send(a, sync(...Array.from({ length: 25 }, (_, j) => i + j + 1)))
  const elapsed = performance.now() - start
  expect(() => send(a, sync(1001))).toThrow(/limit/)
  const record = review()
  expect(record.devices[0].events).toHaveLength(1000)
  console.info({ ms: elapsed, bytes: Buffer.byteLength(JSON.stringify(record)),
    sqliteBytes: db.pragma('page_count', { simple: true }) as number * Number(db.pragma('page_size', { simple: true })) })
})

vi.mock('@/lib/db', () => ({ getDatabase: () => db }))
vi.mock('@/lib/auth', () => ({ trustedProxyUsername: () => null, validateSession: vi.fn(() => ({ ...a, role: 'admin', is_approved: 1 })) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ cookie: 'mc-session=fixture' }) }))
vi.mock('next/navigation', () => ({
  notFound: () => { throw Error('unavailable') },
  redirect: vi.fn(),
}))

it('gates the page and export, then persists a sample from the rendered controls', async () => {
  const { render, screen, fireEvent, cleanup, waitFor } = await import('@testing-library/react/pure')
  const { default: page } = await import('@/app/coordination-pilot/page')
  const { GET } = await import('@/app/coordination-pilot/review/route')
  const { redirect } = await import('next/navigation')
  const props = { searchParams: Promise.resolve({}) }
  try {
    vi.stubEnv('MC_COORDINATION_PILOT', '')
    await expect(page(props)).rejects.toThrow('unavailable')
    await expect(GET()).rejects.toThrow('unavailable')
    vi.stubEnv('MC_COORDINATION_PILOT', '1')
    for (const name of ['Enable sync', 'Request access for this browser', 'Approve device 1', 'Sync sample success']) {
      vi.mocked(redirect).mockClear()
      render(await page(props))
      fireEvent.click(screen.getByRole('button', { name }))
      await waitFor(() => expect(redirect).toHaveBeenCalledWith('/coordination-pilot'))
      cleanup()
    }
    render(await page(props))
    expect(screen.getByText(/Cursor 1 · Last outcome succeeded/)).toBeTruthy()
    const response = await GET()
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect((await response.json()).devices[0]).toMatchObject({ cursor: 1, events: [{ seq: 1, outcome: 'succeeded' }] })
  } finally {
    cleanup()
    vi.unstubAllEnvs()
  }
})

it('replays the customer queue through the host handler after session replacement', async () => {
  const { customerOutbox, syncProviderReceipts } = await import('./customer')
  const { POST } = await import('@/app/coordination-pilot/host/route')
  const { validateSession } = await import('@/lib/auth')
  function post(input: unknown) {
    return POST(new Request('http://localhost/coordination-pilot/host', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-mc-pilot': '1' },
      body: JSON.stringify(input),
    }))
  }
  let local = new Database(':memory:')
  try {
    vi.stubEnv('MC_COORDINATION_PILOT', '1')
    send(a, enable)
    expect((await post(revoke)).status).toBe(403)
    expect((await post({ action: 'request', log: 'x'.repeat(4096) })).status).toBe(413)
    expect(await (await post(request)).json()).toEqual({ device: 1 })
    send(a, approve)
    const identity = { tenant: 1, workspace: 10, device: 1, host: 'local' }
    const queue = customerOutbox(local, identity)
    queue.append('one', 'failed')
    expect(await (await post(queue.batch(0))).json()).toEqual({ cursor: 1 })
    queue.append('two', 'cancelled')
    const disk = local.serialize()
    local.close()
    local = new Database(disk)
    expect(() => customerOutbox(local, { ...identity, tenant: 2 })).toThrow()
    const resumed = customerOutbox(local, identity)
    expect(() => send(other, request)).toThrow(PilotError)
    db.exec('DELETE FROM user_sessions WHERE id=11')
    vi.mocked(validateSession).mockReturnValue({ ...other, role: 'admin', username: 'test',
      display_name: 'Test', last_login_at: null, created_at: 0, updated_at: 0, is_approved: 1 })
    expect(await (await post(request)).json()).toEqual({ device: 1 })
    expect((await post(sync())).status).toBe(409)
    expect(() => send(other, approve)).toThrow(PilotError)
    send(other, { ...approve, generation: 2 })
    expect(await (await post(sync())).json()).toEqual({ cursor: 1 })
    expect(await (await post(resumed.batch(1))).json()).toEqual({ cursor: 2 })
    expect(review(other).devices[0].events.map(e => e.outcome)).toEqual(['failed', 'cancelled'])
    expect(resumed.append('one', 'failed')).toBe(1)
    expect(() => resumed.append('one', 'succeeded')).toThrow(/Conflicting/)
    db.exec(`CREATE TABLE local_provider_receipts(id, host, tenant_id, workspace_id, state, updated_at);
      INSERT INTO local_provider_receipts VALUES ('private-id','local',1,10,'succeeded',1),
        ('foreign','local',2,20,'failed',2), ('pending','local',1,10,'accepted',3),
        ('sibling','other',1,10,'failed',4);`)
    const transport: typeof fetch = async (path, init) => {
      expect(path).toBe('/coordination-pilot/host')
      expect(init?.body).not.toContain('private-id')
      return POST(new Request('http://localhost' + path, init))
    }
    for (const flag of ['MC_LOCAL_PROVIDER_RECEIPTS', 'MC_COORDINATION_PILOT']) {
      vi.stubEnv(flag, '')
      await expect(syncProviderReceipts(db, local, identity, transport)).rejects.toThrow(/disabled/)
      vi.stubEnv(flag, '1')
    }
    for (const source of [{ tenant: 2, workspace: 10 }, { tenant: 1, workspace: 20 }]) {
      const wrong = new Database(':memory:')
      try {
        await expect(syncProviderReceipts(db, wrong, { ...identity, ...source }, transport)).rejects.toThrow(/grant/)
        expect(wrong.prepare('SELECT count(*) FROM receipts').pluck().get()).toBe(0)
      } finally { wrong.close() }
    }
    expect(review(other).devices[0].cursor).toBe(2)
    expect(await syncProviderReceipts(db, local, identity, transport)).toBe(3)
    expect(await syncProviderReceipts(db, local, identity, transport)).toBe(3)
    expect(review(other).devices[0].events.map(e => e.outcome)).toEqual(['failed', 'cancelled', 'succeeded'])
    send(other, revoke)
    expect((await post(resumed.batch(2))).status).toBe(409)
  } finally {
    local.close()
    vi.unstubAllEnvs()
    vi.mocked(validateSession).mockReset()
  }
})

it('keeps X-MC-Review stable through heartbeats and freshness changes but retires revoked access', async () => {
  const { reviewVersion } = await import('@/app/coordination-pilot/review-version')
  const { GET, HEAD } = await import('@/app/coordination-pilot/review/route')
  vi.stubEnv('MC_COORDINATION_PILOT', '1')
  try {
    send(a, enable)
    send(a, request)
    send(a, approve)
    send(a, sync())
    const before = reviewVersion(review())
    expect(review(a, 61_000).devices[0].state).toBe('Stale')
    expect(reviewVersion(review(a, 61_000))).toBe(before)
    send(a, sync(), 62_000)
    expect(reviewVersion(review(a, 62_000))).toBe(before)
    const head = await HEAD()
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect(head.headers.get('Cache-Control')).toContain('no-store')
    expect(head.headers.get('X-MC-Review')).toBe(before)
    expect((await GET()).headers.get('X-MC-Review')).toBe(before)
    send(a, revoke, 63_000)
    expect((await HEAD()).headers.get('X-MC-Review')).not.toBe(before)
  } finally { vi.unstubAllEnvs() }
})

it.each(["UPDATE tenants SET status='suspended' WHERE id=1", 'UPDATE users SET workspace_id=20 WHERE id=1'])(
  'returns a denied HEAD after %s', async sql => {
    const { HEAD } = await import('@/app/coordination-pilot/review/route')
    vi.stubEnv('MC_COORDINATION_PILOT', '1')
    try {
      db.exec(sql)
      const denied = await HEAD()
      expect(denied.status).toBe(403)
      expect(denied.body).toBeNull()
      expect(denied.headers.has('X-MC-Review')).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })

it('propagates storage failures instead of reporting revoked pilot access', async () => {
  const { HEAD } = await import('@/app/coordination-pilot/review/route')
  vi.stubEnv('MC_COORDINATION_PILOT', '1')
  try {
    db.exec('DROP TABLE coordination_policy')
    await expect(HEAD()).rejects.toThrow(/coordination_policy/)
  } finally { vi.unstubAllEnvs() }
})
