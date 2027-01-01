import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { runMigrations } from '@/lib/migrations'
import { getDependencyWake, initScheduler, pauseDependencyWake, scheduleDependencyWake, stopScheduler } from '@/lib/scheduler'

let db: Database.Database
const { broadcast, dispatch } = vi.hoisted(() => ({
  broadcast: vi.fn(),
  dispatch: vi.fn(async () => ({ ok: true, message: '' })),
}))

vi.mock('@/lib/db', () => ({ getDatabase: () => db }))
vi.mock('@/lib/config', () => ({ config: { dbPath: ':memory:' } }))
vi.mock('@/lib/agent-sync', () => ({ syncAgentsFromConfig: async () => ({}) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast } }))
vi.mock('@/lib/webhooks', () => ({}))
vi.mock('@/lib/claude-sessions', () => ({}))
vi.mock('@/lib/sessions', () => ({}))
vi.mock('@/lib/skill-sync', () => ({}))
vi.mock('@/lib/local-agent-sync', () => ({}))
vi.mock('@/lib/recurring-tasks', () => ({}))
vi.mock('@/lib/workspace-isolation', () => ({}))
vi.mock('@/lib/task-dispatch', () => ({
  dispatchAssignedTasks: dispatch,
  autoRouteInboxTasks: async () => ({ ok: true, message: '' }),
  reconcileDeferredTaskCompletions: async () => ({ ok: true, message: '' }),
}))

it('drains only explicitly armed and unpaused tasks on the automatic dispatch tick', async () => {
  db = new Database(':memory:')
  vi.useFakeTimers()
  try {
    runMigrations(db)
    for (const key of ['general.agent_heartbeat', 'webhooks.retry_enabled', 'general.claude_session_scan',
      'general.skill_sync', 'general.local_agent_sync', 'general.gateway_agent_sync', 'general.aegis_review',
      'general.recurring_task_spawn', 'general.stale_task_requeue']) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, 'false')").run(key)
    }
    db.exec(`
      INSERT INTO agents (name, role) VALUES ('builder', 'worker');
      INSERT INTO tasks (id, title, status, assigned_to) VALUES
        (1, 'first', 'done', NULL), (2, 'second', 'review', NULL),
        (3, 'dependent', 'backlog', 'builder'), (4, 'ordinary', 'backlog', 'builder');
    `)
    const key = { tenantId: 1, workspaceId: 1, taskId: 3, attemptId: 'original', dispatchAttempts: 0, dependencyIds: [1, 2] }
    expect(scheduleDependencyWake(key)).toBe(true)
    expect(scheduleDependencyWake(key)).toBe(false)
    expect(scheduleDependencyWake({ ...key, dependencyIds: [1] })).toBe(false)
    expect(getDependencyWake(key)).toMatchObject({ state: 'waiting', dependencyIds: [1, 2], dispatchAttempts: 0 })
    expect(getDependencyWake({ ...key, tenantId: 2 })).toBeNull()
    initScheduler()
    const tick = () => vi.advanceTimersByTimeAsync(60_000)
    const assigned = () => db.prepare("SELECT id FROM tasks WHERE status = 'assigned'").all()
    await tick()
    expect(assigned()).toEqual([])
    db.exec("INSERT INTO settings (key, value) VALUES ('general.dependency_wakes', 'true')")
    await tick()
    expect(assigned()).toEqual([])
    expect(pauseDependencyWake(key, true)).toBe(true)
    db.exec("UPDATE tasks SET status = 'done' WHERE id = 2")
    await tick()
    expect(assigned()).toEqual([])
    expect(pauseDependencyWake(key, false)).toBe(true)
    db.exec("UPDATE tasks SET title = 'renamed' WHERE id = 3")
    await tick()
    await tick()
    expect(assigned()).toEqual([{ id: 3 }])
    expect(getDependencyWake(key)).toMatchObject({ state: 'resumed', resumedAt: expect.any(Number) })
    expect(dispatch).toHaveBeenCalledTimes(5)
    expect(broadcast).toHaveBeenCalledExactlyOnceWith('task.status_changed', {
      id: 3, assigned_to: 'builder', workspace_id: 1, previous_status: 'backlog', status: 'assigned',
    })
    db.exec("UPDATE tasks SET status = 'backlog' WHERE id = 3")
    expect(scheduleDependencyWake({ ...key, attemptId: 'redelivery' })).toBe(false)
    expect(getDependencyWake({ tenantId: 1, workspaceId: 1, taskId: 3, dispatchAttempts: 0 }))
      .toMatchObject({ attemptId: 'original', state: 'resumed', dependencyIds: [1, 2] })
    await tick()
    expect(assigned()).toEqual([])
    expect(db.prepare("SELECT entity_id FROM activities WHERE type = 'task_dependency_resumed'").all()).toEqual([{ entity_id: 3 }])
  } finally {
    stopScheduler()
    vi.useRealTimers()
    db.close()
  }
})
