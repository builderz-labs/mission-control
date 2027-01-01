import { beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'

// Exercise the real queue SQL against an in-memory SQLite database.
let db: Database.Database

vi.mock('@/lib/auth', () => ({
  requireRole: vi.fn(() => ({ user: { username: 'admin', role: 'admin', workspace_id: 1 } })),
}))
vi.mock('@/lib/rate-limit', () => ({ agentTaskLimiter: vi.fn(() => null) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/db', () => ({ getDatabase: () => db }))

function addTask(title: string, status: string, assignedTo: string | null, priority = 'medium') {
  db.prepare(
    `INSERT INTO tasks (workspace_id, title, status, assigned_to, priority, created_at, updated_at)
     VALUES (1, ?, ?, ?, ?, unixepoch(), unixepoch())`,
  ).run(title, status, assignedTo, priority)
}

async function poll(agent: string, maxCapacity?: number) {
  const { GET } = await import('@/app/api/tasks/queue/route')
  const qs = maxCapacity ? `&max_capacity=${maxCapacity}` : ''
  const res = await GET(new NextRequest(`http://localhost/api/tasks/queue?agent=${agent}${qs}`))
  return (await res.json()) as { task: { title: string } | null; reason: string }
}

describe('GET /api/tasks/queue capacity', () => {
  beforeEach(() => {
    vi.resetModules()
    db = new Database(':memory:')
    db.exec(`CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id INTEGER, title TEXT, status TEXT,
      assigned_to TEXT, priority TEXT, due_date INTEGER, created_at INTEGER, updated_at INTEGER,
      tags TEXT, metadata TEXT)`)
  })

  it('skips owner holds and retires the previous run on a fresh claim', async () => {
    addTask('held', 'awaiting_owner', 'scout')
    db.exec(`UPDATE tasks SET metadata = '{"dispatch_claim":"old","async_state":"pending","dispatch_run_id":"old","target_session":"keep"}'`)
    expect((await poll('scout')).task).toBeNull()
    db.exec("UPDATE tasks SET status = 'assigned'")
    expect((await poll('scout')).task?.title).toBe('held')
    const row = db.prepare('SELECT metadata FROM tasks').get() as { metadata: string }
    expect(JSON.parse(row.metadata)).toEqual({ target_session: 'keep' })
  })

  it('default capacity keeps returning the current task', async () => {
    addTask('current', 'in_progress', 'scout')
    addTask('next', 'inbox', null)
    const body = await poll('scout')
    expect(body.reason).toBe('continue_current')
    expect(body.task?.title).toBe('current')
  })

  it('max_capacity > 1 claims another task while below capacity', async () => {
    addTask('current', 'in_progress', 'scout')
    addTask('next', 'inbox', null)
    const body = await poll('scout', 3)
    expect(body.reason).toBe('assigned')
    expect(body.task?.title).toBe('next')
  })

  it('reports at_capacity once max_capacity tasks are in progress', async () => {
    addTask('a', 'in_progress', 'scout')
    addTask('b', 'in_progress', 'scout')
    addTask('c', 'inbox', null)
    const body = await poll('scout', 2)
    expect(body).toMatchObject({ reason: 'at_capacity', task: null })
  })

  it('falls back to the current task when nothing new is available', async () => {
    addTask('current', 'in_progress', 'scout')
    const body = await poll('scout', 3)
    expect(body.reason).toBe('continue_current')
  })

  it('never hands the same task to two agents', async () => {
    for (let i = 0; i < 5; i++) addTask(`t${i}`, 'inbox', null)
    const results = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => poll(n)))
    const titles = results.map((r) => r.task?.title).filter(Boolean)
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles).toHaveLength(5)
  })
})
