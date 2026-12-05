import { beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'

let db: Database.Database
const broadcast = vi.fn()

vi.mock('@/lib/auth', () => ({
  requireRole: vi.fn(() => ({ user: { username: 'admin', role: 'admin', workspace_id: 1 } })),
}))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: vi.fn(() => null) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast } }))
vi.mock('@/lib/github-sync-engine', () => ({ pushTaskToGitHub: vi.fn(), syncTaskOutbound: vi.fn() }))
vi.mock('@/lib/gnap-sync', () => ({ pushTaskToGnap: vi.fn() }))
vi.mock('@/lib/task-dispatch', () => ({ reconcileDeferredTaskCompletions: vi.fn() }))
vi.mock('@/lib/db', () => ({ getDatabase: () => db, db_helpers: { logActivity: vi.fn() } }))

describe('PUT /api/tasks bulk status update', () => {
  beforeEach(() => {
    vi.resetModules()
    broadcast.mockClear()
    db = new Database(':memory:')
    db.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, workspace_id INTEGER, title TEXT, status TEXT,
      updated_at INTEGER, completed_at INTEGER)`)
    db.prepare(`INSERT INTO tasks VALUES (1, 1, 'mine', 'inbox', 0, NULL)`).run()
    db.prepare(`INSERT INTO tasks VALUES (2, 2, 'other workspace', 'inbox', 0, NULL)`).run()
  })

  it('counts and broadcasts only tasks that exist in the caller workspace', async () => {
    const { PUT } = await import('@/app/api/tasks/route')
    const res = await PUT(new NextRequest('http://localhost/api/tasks', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: [
        { id: 1, status: 'in_progress' },
        { id: 2, status: 'in_progress' },
        { id: 999999, status: 'in_progress' },
      ] }),
    }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, updated: 1 })
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast.mock.calls[0][1]).toMatchObject({ id: 1, status: 'in_progress' })
    expect(db.prepare('SELECT status FROM tasks WHERE id = 2').get()).toEqual({ status: 'inbox' })
  })
})
