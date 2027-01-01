// @vitest-environment node
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runMigrations } from '@/lib/migrations'
import { GET, POST } from './route'

const user = { role: 'operator', username: 'test-human', workspace_id: 1, sessionId: 1, agent_name: '' }
let db: Database.Database
vi.mock('@/lib/auth', () => ({ requireRole: (_request: Request, role: string) =>
  role === 'operator' && user.role === 'viewer' ? { error: 'Denied', status: 403 } : { user } }))
vi.mock('@/lib/db', () => ({ getDatabase: () => db }))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null }))
const url = 'http://localhost/api/missions'
const post = (command: unknown, workspace_id = 1) => POST(new NextRequest(url, {
  method: 'POST', body: JSON.stringify({ command, workspace_id }),
}))
beforeEach(() => {
  db = new Database(':memory:')
  runMigrations(db)
  Object.assign(user, { role: 'operator', sessionId: 1, agent_name: '' })
})
afterEach(() => db.close())

it('requires a human session, operator authority and matching workspace for writes', async () => {
  const command = { action: 'approve', id: 1, revision: 1, version: 1 }
  expect((await post(command, 2)).status).toBe(409)
  user.role = 'viewer'
  expect((await post(command)).status).toBe(403)
  expect((await GET(new NextRequest(url)).json()).canEdit).toBe(false)
  user.role = 'admin'
  user.agent_name = 'agent'
  expect((await post(command)).status).toBe(403)
  user.agent_name = ''
  user.sessionId = NaN
  expect((await post(command)).status).toBe(403)
})

it('rejects cyclic dependencies and limits the Home projection', async () => {
  const project = db.prepare("INSERT INTO projects(workspace_id,name,slug,ticket_prefix) VALUES (1,'Local','local','LOC') RETURNING id,name").get()
  const plan = { goal: 'Example', project, budgetUsd: 0, steps: [{ title: 'Review', agent: null, after: [0] }] }
  const command = { action: 'create', plan, requestId: crypto.randomUUID().replaceAll('-', '') }
  expect((await post(command)).status).toBe(400)
  plan.steps[0].after = []
  expect((await post(command)).status).toBe(200)
  expect(await GET(new NextRequest(url + '?decisions=1')).json()).toEqual({
    workspace_id: 1, canEdit: true,
    missions: [{ id: 1, goal: 'Example', status: 'draft', updated_at: expect.any(Number) }],
  })
})
