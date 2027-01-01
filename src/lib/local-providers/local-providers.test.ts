// @vitest-environment node
import Database from 'better-sqlite3'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSession } from '../auth'
import { runMigrations } from '../migrations'
import { GET, POST } from '../../app/api/local-providers/route'
import { discover, preview } from './discovery'
import { localProviderReceipts } from './receipts'

let db: Database.Database
const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn }))
vi.mock('../db', () => ({ getDatabase: () => db }))
vi.mock('../security-events', () => ({ logSecurityEvent: vi.fn() }))
vi.mock('../agent-runtimes', () => ({
  getRuntimeCapabilities: (provider: string) => ({ dispatch: !['hermes', 'opencode'].includes(provider) }),
  getRuntimeMeta: (name: string) => ({ name }),
}))
vi.mock('../rate-limit', () => ({ heavyLimiter: () => null, readLimiter: () => null, mutationLimiter: () => null }))

const origin = 'https://fixture.invalid'
let admin: string, viewer: string
beforeEach(() => {
  vi.stubEnv('MC_LOCAL_PROVIDER_ORIGIN', origin)
  vi.stubEnv('MC_LOCAL_PROVIDER_HOST', 'test-host')
  vi.stubEnv('MC_LOCAL_PROVIDER_WORKSPACE', '1')
  vi.stubEnv('MC_LOCAL_PROVIDER_ACCOUNT', 'fixture')
  vi.stubEnv('MC_DISABLE_RUNTIME_SCAN', '1')
  db = new Database(':memory:')
  runMigrations(db)
  runMigrations(db)
  db.exec(`
    INSERT INTO users (id, username, display_name, password_hash, role) VALUES
      (91, 'desk', 'Desk', 'unused', 'admin'), (92, 'phone', 'Phone', 'unused', 'viewer');
    INSERT INTO tasks (id, title, workspace_id) VALUES (41, 'private', 1), (42, 'other', 2);
  `)
  admin = createSession(91).token
  viewer = createSession(92).token
})
afterEach(() => { db.close(); vi.unstubAllEnvs(); vi.useRealTimers() })

async function call(token: string, body?: object, extra = {}) {
  const request = new Request(origin + '/api/local-providers', {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { origin, host: 'fixture.invalid', 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', cookie: '__Host-mc-session=' + token, ...extra },
  })
  const response = await (body ? POST(request) : GET(request))
  return { status: response.status, data: await response.json() }
}

it('upgrades a populated pre-grant database once without changing tasks or sessions', async () => {
  db.exec("DROP TABLE local_provider_grants; DELETE FROM schema_migrations WHERE id = '059_local_provider_grants'")
  const rows = () => ({
    tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    sessions: db.prepare('SELECT * FROM user_sessions ORDER BY id').all(),
  })
  const before = rows()
  runMigrations(db)
  runMigrations(db)
  expect(rows()).toEqual(before)
  expect(db.prepare("SELECT count(*) FROM schema_migrations WHERE id = '059_local_provider_grants'").pluck().get()).toBe(1)
  expect(db.pragma('foreign_key_check')).toEqual([])
  expect((await call(viewer, { action: 'request', task: 41 })).status).toBe(200)
})

it('confirms one task in a second browser and reconciles 20 times without replay', async () => {
  const request = await call(viewer, { action: 'request', task: 41 })
  const { code, devices } = request.data
  expect(request.data.snapshot).toBeNull()
  expect((await call(admin)).data.code).toBeNull()
  const confirm = { action: 'confirm', id: devices[0].id, code }
  expect((await call(viewer, confirm)).status).toBe(409)
  expect((await call(admin, { ...confirm, code: '0000000000000000' })).status).toBe(409)
  expect((await call(admin, confirm)).status).toBe(200)
  expect((await call(admin, confirm)).status).toBe(409)
  const other = createSession(92).token
  expect((await call(other)).data.snapshot).toBeNull()
  for (let i = 0; i < 20; i++) {
    if (i === 10) db.exec("UPDATE tasks SET status='review' WHERE id=41")
    const changes = db.prepare('SELECT total_changes()').pluck().get()
    const result = await call(viewer)
    expect(result.data.snapshot).toEqual({ id: 41, status: i < 10 ? 'inbox' : 'review', updated_at: expect.any(Number) })
    expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(changes)
  }
  expect((await call(other, { action: 'revoke', id: confirm.id })).status).toBe(409)
  expect((await call(admin, { action: 'revoke', id: confirm.id })).status).toBe(200)
  expect((await call(viewer)).data.snapshot).toBeNull()
})

it('rejects wrong scope, expired challenges, self-confirmation, and extra fields', async () => {
  expect((await call('', { action: 'scan' })).status).toBe(403)
  expect((await call(viewer, { action: 'scan', host: 'test-host', account: 'fixture' })).status).toBe(403)
  expect((await call(admin, { action: 'scan', host: 'test-host', account: 'previous' })).status).toBe(409)
  expect((await call(admin, { action: 'scan' }, { origin: 'https://else.invalid' })).status).toBe(403)
  expect((await call(admin, { action: 'scan', command: 'ignored' })).status).toBe(400)
  expect((await call(admin, { action: 'request', task: 41, padding: 'x'.repeat(3000) }, { 'content-length': '1' })).status).toBe(400)
  expect((await call(viewer, { action: 'request', task: 42 })).status).toBe(409)
  const { data } = await call(admin, { action: 'request', task: 41 })
  const confirm = { action: 'confirm', id: data.devices[0].id, code: data.code }
  expect((await call(admin, confirm)).status).toBe(409)
  expect((await call(createSession(91).token, confirm)).status).toBe(409)
  vi.useFakeTimers()
  vi.advanceTimersByTime(301000)
  expect((await call(createSession(91).token, confirm)).status).toBe(409)
  expect((await call(admin)).data.devices).toEqual([])
})

it('returns only the current claim status to the paired browser and revokes it without deleting evidence', async () => {
  vi.stubEnv('MC_LOCAL_PROVIDER_RECEIPTS', '1')
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_provider_receipts'").get()) localProviderReceipts.up(db)
  const { data } = await call(viewer, { action: 'request', task: 41 })
  const id = data.devices[0].id
  await call(admin, { action: 'confirm', id, code: data.code })
  // Simulate losing the confirmation response. Only the original grant survives.
  expect((await call(admin, { action: 'confirm', id, code: data.code })).status).toBe(409)
  expect(db.prepare('SELECT count(*) FROM local_provider_grants WHERE challenge IS NULL').pluck().get()).toBe(1)
  db.prepare(`INSERT INTO local_provider_receipts
    (id, host, tenant_id, workspace_id, task_id, agent_id, claim, decision, adapter, state)
    VALUES ('ticket', ?, 1, 1, 41, 5, 'current', 'decision', 'claude', 'accepted')`)
    .run(JSON.stringify([origin, 'test-host', 'fixture']))
  expect((await call(viewer)).data.receipt).toBeNull()
  db.exec(`UPDATE tasks SET metadata='{"dispatch_claim":"current"}' WHERE id=41`)
  expect((await call(viewer)).data.receipt).toEqual({ state: 'accepted', updated_at: expect.any(Number) })
  expect((await call(createSession(92).token)).data.receipt).toBeNull()
  await call(admin, { action: 'revoke', id })
  expect((await call(viewer)).data.receipt).toBeNull()
  expect(db.prepare('SELECT count(*) FROM local_provider_receipts').pluck().get()).toBe(1)
})

it('expires an active grant and removes session-bound access on logout', async () => {
  vi.useFakeTimers()
  const { data } = await call(viewer, { action: 'request', task: 41 })
  expect((await call(admin, { action: 'confirm', id: data.devices[0].id, code: data.code })).status).toBe(200)
  vi.advanceTimersByTime(3_600_001)
  expect((await call(viewer)).data.snapshot).toBeNull()
  db.exec('DELETE FROM user_sessions WHERE user_id = 92')
  expect((await call(viewer)).status).toBe(403)
  expect(db.prepare('SELECT count(*) FROM local_provider_grants').pluck().get()).toBe(0)
})

it('never runs probes when disabled and validates exact route tuples', async () => {
  const probe = vi.fn(async () => true)
  const env = { ...process.env, MC_LOCAL_CLAUDE_BIN: process.execPath, MC_LOCAL_CODEX_BIN: process.execPath }
  expect(await discover(env, probe)).toEqual([])
  expect(probe).not.toHaveBeenCalled()
  const evidence = await discover({ ...env, MC_DISABLE_RUNTIME_SCAN: '0' }, probe)
  expect(probe.mock.calls).toEqual(expect.arrayContaining([
    [process.execPath, ['auth', 'status', '--json']], [process.execPath, ['login', 'status']],
  ]))
  const [claude, codex] = evidence
  expect(claude).toMatchObject({ installed: true, authenticated: true, reachable: null, authorized: false })
  expect(preview(evidence, 'claude', claude.models[0], null)?.runtime_type).toBe('claude')
  expect(preview(evidence, 'claude', claude.models[0], 'high')).toBeNull()
  const fixture = [{ ...codex, supported: true, reason: null, models: ['fixture'], efforts: ['medium'] }]
  expect(preview(fixture, 'codex', 'fixture', 'medium')?.config.dispatchModel).toBe('fixture')
  expect(preview(fixture, 'codex', 'fixture', 'other')).toBeNull()
  expect(preview(fixture, 'claude', 'fixture', null)).toBeNull()
  expect(preview([{ ...claude, authenticated: null }], 'claude', claude.models[0], null)).toBeNull()
})

it('scopes registrations and owner holds to the configured shared workspace and admin session', async () => {
  db.exec(`
    INSERT INTO agents(name,role,workspace_id,runtime_type) VALUES
      ('one','worker',1,'claude'),('two','worker',2,'claude'),('three','worker',2,'codex');
    UPDATE tasks SET status='awaiting_owner';
  `)
  const { data } = await call(admin)
  expect(data.registrations).toEqual([{ provider: 'claude', count: 1 }])
  expect(data.held).toBe(1)
  expect(data.inventory.map((r: { provider: string }) => r.provider)).toEqual(['claude', 'codex', 'opencode', 'hermes', 'openclaw', 'local'])
  expect(data.inventory.every((r: { checkedAt: number | null }) => r.checkedAt === null)).toBe(true)
  const restricted = (await call(viewer)).data
  for (const key of ['inventory', 'registrations', 'held']) expect(restricted).not.toHaveProperty(key)
  db.exec("UPDATE workspaces SET isolation='strict' WHERE id=1")
  expect((await call(admin)).status).toBe(403)
  expect((await call(admin, { action: 'scan' })).status).toBe(403)
})

it('rechecks permissions after the request body arrives', async () => {
  const { data } = await call(viewer, { action: 'request', task: 41 })
  const pending = call(admin, { action: 'confirm', id: data.devices[0].id, code: data.code })
  db.exec("UPDATE users SET role='viewer' WHERE id=91")
  expect((await pending).status).toBe(403)
  expect((await call(viewer)).data.snapshot).toBeNull()
})

it('never runs extra adapters and leaves endpoint and login evidence unknown', async () => {
  const probe = vi.fn(async () => true)
  const evidence = await discover({
    NODE_ENV: 'test',
    MC_LOCAL_PROVIDER_HOST: 'test', MC_LOCAL_PROVIDER_ORIGIN: origin, MC_LOCAL_PROVIDER_ACCOUNT: 'profile',
    MC_LOCAL_PROVIDER_WORKSPACE: '1', MC_LOCAL_OPENCODE_BIN: process.execPath, MC_LOCAL_HERMES_BIN: process.execPath,
    MC_LOCAL_OPENCLAW_BIN: process.execPath, LOCAL_LLM_ENDPOINT: 'https://remote.invalid',
    MC_LOCAL_PROVIDER_MODELS: 'fixture', MC_LOCAL_OPENCLAW_MODELS: 'gateway-model,Manual,external,NONE',
  }, probe)
  expect(probe).not.toHaveBeenCalled()
  for (const item of evidence.slice(2, 5)) {
    expect(item).toMatchObject({ installed: true, authenticated: null, reachable: null, authorized: false })
  }
  for (const provider of ['opencode', 'hermes'] as const) {
    expect(preview(evidence, provider, 'fixture', null)).toBeNull()
  }
  expect(preview(evidence, 'local', 'local/fixture', null)).toBeNull()
  expect(preview(evidence, 'openclaw', 'unlisted', null)).toBeNull()
  expect(evidence[4].models).toEqual(['gateway-model'])
})

it('passes only the fixed status environment to the CLI', async () => {
  vi.stubEnv('MC_FIXTURE_ONLY', 'excluded')
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', 0))
    return child
  })
  const [claude] = await discover({
    NODE_ENV: 'test', MC_LOCAL_PROVIDER_HOST: 'test', MC_LOCAL_PROVIDER_ORIGIN: origin,
    MC_LOCAL_PROVIDER_ACCOUNT: 'profile', MC_LOCAL_PROVIDER_WORKSPACE: '1',
    MC_LOCAL_CLAUDE_BIN: process.execPath,
  })
  expect(claude.authenticated).toBe(true)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(spawn).toHaveBeenCalledWith(process.execPath, ['auth', 'status', '--json'], expect.objectContaining({
    stdio: 'ignore',
    env: { HOME: process.env.HOME, PATH: process.env.PATH, CI: '1', NODE_ENV: 'production' },
  }))
})
