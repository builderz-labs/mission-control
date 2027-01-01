// @vitest-environment node
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as catalog from './catalog'
import { authorizeExtension, listExtensions } from './index'
import { extensionMigration } from './migration'
import { GET, POST } from '@/app/api/extensions/route'

let db: Database.Database
const admin = { id: 11, workspace_id: 1, tenant_id: 10, sessionId: 7, role: 'admin', is_approved: 1 }
let user: Partial<typeof admin>
vi.mock('@/lib/auth', () => ({ requireRole: () => ({ user }) }))
vi.mock('@/lib/db', () => ({ getDatabase: () => db }))

const id = 'agent-security'
const scope = { workspaceId: 1, actorId: 11 }
const [first, legacy] = catalog.releases(id)
const allow = () => authorizeExtension(db, scope, 'security.reports.read')
const url = 'http://localhost/api/extensions'
function post(action: string, revision: number, extra: Record<string, unknown> = {}) {
  return POST(new Request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ action, revision, id, digest: first.digest, publisher: first.publisher, workspaceId: 1, ...extra }),
  }))
}
async function enable() {
  expect((await post('pin', 0)).status).toBe(200)
  expect(allow()).toBe(false)
  expect((await post('enable', 1, { grant: first.capability })).status).toBe(200)
  expect(allow()).toBe(true)
}

beforeEach(() => {
  user = admin
  db = new Database(':memory:')
  db.exec(`CREATE TABLE workspaces(id INTEGER PRIMARY KEY, tenant_id INTEGER);
    INSERT INTO workspaces VALUES(1,10),(2,20);
    CREATE TABLE users(id INTEGER PRIMARY KEY,workspace_id INTEGER,role TEXT,is_approved INTEGER);
    INSERT INTO users VALUES(11,1,'admin',1),(22,2,'admin',1);`)
  extensionMigration.up(db)
})
afterEach(() => {
  db.close()
  vi.restoreAllMocks()
})

describe('extension management', () => {
  it('rejects unknown code, publisher, schema, capability and stale or unreviewed pins', async () => {
    const data = { schemaVersion: 1, id, publisher: first.publisher, version: first.version, capability: first.capability, adapter: first.adapter }
    expect(catalog.pin(data)).toEqual(first)
    for (const extra of [{ adapter: { ...first.adapter, operation: 'preview-offline' } }, { command: 'ignored' }, { publisher: 'other' }, { schemaVersion: 2 }, { capability: 'payments.preview' }]) {
      expect(() => catalog.pin({ ...data, ...extra })).toThrow()
    }
    expect((await post('pin', 0, { digest: '0'.repeat(64) })).status).toBe(409)
    expect((await post('pin', 0, { publisher: 'other' })).status).toBe(400)
    expect((await post('pin', 0, { url })).status).toBe(400)
    expect((await post('pin', 0)).status).toBe(200)
    expect((await post('enable', 1, { grant: 'payments.preview' })).status).toBe(409)
    expect((await post('enable', 1)).status).toBe(409)
    expect(allow()).toBe(false)
  })

  it('isolates workspace reads, grants, audit events and session roles', async () => {
    await enable()
    expect(authorizeExtension(db, scope, 'payments.preview')).toBe(false)
    expect(authorizeExtension(db, { workspaceId: 1, actorId: 22 }, first.capability)).toBe(false)
    expect((await post('disable', 2, { workspaceId: 2 })).status).toBe(409)
    user = { ...admin, workspace_id: 2, id: 22 }
    expect((await GET(new Request(url))).status).toBe(403)
    user.tenant_id = 20
    const response = await GET(new Request(url))
    expect(await response.json()).toMatchObject({ workspaceId: 2, events: [], items: [{ enabled: false }, { enabled: false }] })
    expect(authorizeExtension(db, { workspaceId: 2, actorId: 22 }, first.capability)).toBe(false)
    expect((await post('disable', 2)).status).toBe(409)
    expect(allow()).toBe(true)
    user = { ...admin }
    delete user.sessionId
    expect((await post('disable', 2)).status).toBe(403)
    user = admin
    db.exec("UPDATE users SET role='viewer' WHERE id=11")
    expect((await post('disable', 2)).status).toBe(403)
    expect(allow()).toBe(false)
  })

  it('distinguishes disable from revoke, checks revision and rechecks pins at use', async () => {
    await enable()
    extensionMigration.up(db)
    expect((await post('disable', 2)).status).toBe(200)
    expect(allow()).toBe(false)
    expect(listExtensions(db, 1).items[0].granted).toBe(true)
    expect((await post('revoke', 3)).status).toBe(200)
    expect(listExtensions(db, 1).items[0].granted).toBe(false)
    expect((await post('enable', 3, { grant: first.capability })).status).toBe(409)
    expect(allow()).toBe(false)
    expect((await post('enable', 4, { grant: first.capability })).status).toBe(200)
    expect(allow()).toBe(true)
    db.exec("UPDATE extension_pins SET publisher='other'")
    expect(allow()).toBe(false)
    db.exec("UPDATE extension_pins SET publisher='mission-control',digest='bad'")
    expect(allow()).toBe(false)
    expect(listExtensions(db, 1).events.map(event => event.action)).toEqual([
      'deny', 'deny', 'allow', 'enable', 'deny', 'revoke', 'deny', 'disable', 'allow', 'enable', 'deny', 'pin',
    ])
  })

  it('requires explicit update and fresh consent both ways, and rejects withdrawn versions', async () => {
    expect((await post('pin', 0, { digest: legacy.digest })).status).toBe(200)
    expect((await post('enable', 1, { digest: legacy.digest, grant: legacy.capability })).status).toBe(200)
    expect(allow()).toBe(true)
    expect((await post('pin', 2)).status).toBe(200)
    expect(allow()).toBe(false)
    expect((await post('enable', 3, { grant: first.capability })).status).toBe(200)
    expect(allow()).toBe(true)
    expect((await post('rollback', 4, { digest: legacy.digest })).status).toBe(200)
    expect(listExtensions(db, 1).items[0]).toMatchObject({ current: legacy, granted: false })
    expect(allow()).toBe(false)
    expect((await post('enable', 5, { digest: legacy.digest, grant: legacy.capability })).status).toBe(200)
    expect(allow()).toBe(true)
    expect((await post('disable', 6, { digest: legacy.digest })).status).toBe(200)
    expect(listExtensions(db, 1).items[0].granted).toBe(false)
    expect((await post('enable', 7, { digest: legacy.digest, grant: legacy.capability })).status).toBe(200)
    const original = catalog.releases
    vi.spyOn(catalog, 'releases').mockImplementation(key => key === id ? [first] : original(key))
    expect(allow()).toBe(false)
    expect((await post('enable', 8, { digest: legacy.digest, grant: legacy.capability })).status).toBe(409)
  })
})
