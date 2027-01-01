// @vitest-environment node
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from '../migrations'
import { GET, POST } from '@/app/api/memory/knowledge/route'

let db: Database.Database
const user = { id: 8, username: 'Editor', role: 'operator', workspace_id: 1, tenant_id: 1, agent_name: '' }
vi.mock('@/lib/db', () => ({ getDatabase: () => db }))
vi.mock('@/lib/auth', () => ({
  requireRole: (_request: Request, role: string) => role === 'operator' && user.role === 'viewer'
    ? { error: 'Denied', status: 403 } : { user },
}))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null }))

const url = 'http://localhost/api/memory/knowledge'
const get = (query = 'projectId=1') => GET(new NextRequest(url + '?' + query))
const post = (body: object) => POST(new NextRequest(url, {
  method: 'POST', body: JSON.stringify({ projectId: 1, ...body }),
}))
const fields = { title: 'Release notes', kind: 'decision', body: '<script>example</script>', source: 'Notes #2' }
async function create(projectId = 1) {
  const response = await post({ action: 'create', projectId, ...fields })
  expect(response.status).toBe(200)
  return response.json()
}

beforeEach(() => {
  Object.assign(user, { username: 'Editor', role: 'operator', workspace_id: 1, tenant_id: 1, agent_name: '' })
  db = new Database(':memory:')
  runMigrations(db)
  db.prepare("INSERT OR IGNORE INTO projects (id,workspace_id,name,slug,ticket_prefix) VALUES (1,1,'Alpha','alpha','AL'),(2,1,'Beta','beta','BE')").run()
})
afterEach(() => db.close())

describe('project knowledge route with migrated SQLite', () => {
  it('pins provenance and requires fresh review after each edit', async () => {
    const ref = await create()
    const handoff = { action: 'handoff', selection: [ref] }
    expect((await post(handoff)).status).toBe(409)
    user.username = 'Reviewer'
    expect((await post({ action: 'review', ...ref })).status).toBe(200)
    const { context } = await (await post(handoff)).json()
    expect(context).toMatch(/^Untrusted project references/)
    expect(JSON.parse(context.split('\n')[1])).toMatchObject([{ ...fields, ...ref, author: 'Editor', reviewedBy: 'Reviewer', projectId: 1 }])
    const next = await (await post({ action: 'edit', ...fields, ...ref, source: '', body: 'Revision' })).json()
    expect(next.version).toBe(2)
    expect((await post(handoff)).status).toBe(409)
    expect((await post({ action: 'delete', ...ref })).status).toBe(409)
    expect((await (await get('projectId=1&reviewed=1')).json()).entries).toEqual([])
    runMigrations(db)
    const { entries } = await (await get('projectId=1&id=' + ref.id)).json()
    expect(entries).toMatchObject([{ version: 2, reviewedBy: null, source: null }, { version: 1, ...fields }])
  })

  it('rejects mixed projects and scopes history, reads and writes to the authenticated workspace and tenant', async () => {
    const ref = await create()
    const other = await create(2)
    await post({ action: 'review', ...ref })
    await post({ action: 'review', ...other, projectId: 2 })
    expect((await post({ action: 'handoff', selection: [ref, other] })).status).toBe(409)
    expect((await post({ action: 'delete', ...ref, projectId: 2 })).status).toBe(409)
    expect((await (await get('projectId=2&id=' + ref.id)).json()).entries).toEqual([])
    user.tenant_id = 2
    expect((await get()).status).toBe(404)
    user.tenant_id = 1
    user.workspace_id = 2
    expect((await get()).status).toBe(404)
    expect((await post({ action: 'delete', ...ref })).status).toBe(404)
    user.workspace_id = 0
    expect((await get()).status).toBe(400)
  })

  it('isolates populated workspaces within and across tenants', async () => {
    db.exec(`
      INSERT INTO tenants (id,slug,display_name,linux_user,openclaw_home,workspace_root)
        VALUES (2,'second','Second','second','/fixture','/fixture')
      ;
      INSERT INTO workspaces (id,slug,name,tenant_id) VALUES (2,'sibling','Sibling',1),(3,'foreign','Foreign',2);
      INSERT INTO projects (id,workspace_id,name,slug,ticket_prefix)
        VALUES (3,2,'Sibling','sibling','SI'),(4,3,'Foreign','foreign','FO')
    `)
    for (const [workspace, tenant, project] of [[2, 1, 3], [3, 2, 4]]) {
      Object.assign(user, { workspace_id: workspace, tenant_id: tenant })
      const ref = await create(project)
      expect((await get('projectId=' + project)).status).toBe(200)
      Object.assign(user, { workspace_id: 1, tenant_id: 1 })
      expect((await get('projectId=' + project)).status).toBe(404)
      expect((await post({ action: 'delete', projectId: project, ...ref })).status).toBe(404)
    }
  })

  it('pages reviewed entries without duplicates at the 50-entry boundary', async () => {
    for (let i = 0; i < 51; i++) {
      const ref = await create()
      expect((await post({ action: 'review', ...ref })).status).toBe(200)
    }
    const first = await (await get('projectId=1&reviewed=1')).json()
    const second = await (await get('projectId=1&reviewed=1&page=2')).json()
    expect(first.hasMore).toBe(true)
    expect(first.entries).toHaveLength(50)
    expect(second.hasMore).toBe(false)
    expect(second.entries).toHaveLength(1)
    expect(first.entries).not.toContainEqual(second.entries[0])
  })

  it('permits archived inspection and purges all versions without copying content into the audit log', async () => {
    const ref = await create()
    const next = await (await post({ action: 'edit', ...fields, ...ref })).json()
    await post({ action: 'review', ...next })
    db.exec("UPDATE projects SET status='archived' WHERE id=1")
    expect((await get()).status).toBe(200)
    expect((await post({ action: 'handoff', selection: [next] })).status).toBe(404)
    expect((await post({ action: 'create', ...fields })).status).toBe(404)
    expect((await post({ action: 'delete', ...next })).status).toBe(200)
    expect(db.prepare('SELECT * FROM project_knowledge_versions').all()).toEqual([])
    expect(db.prepare("SELECT detail FROM audit_log WHERE action='knowledge.delete'").get()).toEqual({ detail: JSON.stringify({ id: ref.id }) })
  })

  it('requires explicit scope, rejects forged provenance, and limits agent and viewer access', async () => {
    expect((await get('')).status).toBe(400)
    expect((await get('projectId=1&projectId=2')).status).toBe(400)
    expect((await post({ action: 'create', ...fields, reviewedBy: 'Fake' })).status).toBe(400)
    user.role = 'viewer'
    expect((await get()).status).toBe(200)
    expect((await post({ action: 'create', ...fields })).status).toBe(403)
    user.agent_name = 'confined'
    expect((await get()).status).toBe(403)
  })
})
