import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '@/lib/migrations'
import { registerDependencyWake, runDependencyWakes, setDependencyWakePaused } from '@/lib/dependency-wakes'

type WakeInput = Parameters<typeof registerDependencyWake>[1]

let dir: string
let db: InstanceType<typeof Database>
let filename: string

function openDatabase(path = filename) {
  const connection = new Database(path)
  connection.pragma('foreign_keys = ON')
  runMigrations(connection)
  return connection
}

function createFixture(connection = db) {
  connection.prepare("INSERT OR REPLACE INTO settings (key, value, category) VALUES ('general.dependency_wakes', 'true', 'general')").run()
  connection.prepare("INSERT OR IGNORE INTO agents (id, name, role, workspace_id) VALUES (10, 'wake-agent', 'worker', 1)").run()
  const projectId = (connection.prepare("SELECT id FROM projects WHERE workspace_id = 1 AND slug = 'general'").get() as { id: number }).id
  const depId = Number(connection.prepare("INSERT INTO tasks (title, status, workspace_id, project_id) VALUES ('dependency', 'done', 1, ?)").run(projectId).lastInsertRowid)
  const targetId = Number(connection.prepare("INSERT INTO tasks (title, status, assigned_to, workspace_id, project_id) VALUES ('dependent', 'backlog', 'wake-agent', 1, ?)").run(projectId).lastInsertRowid)
  const input: WakeInput = {
    tenantId: 1,
    workspaceId: 1,
    taskId: targetId,
    attemptId: 'attempt-a',
    dispatchAttempts: 0,
    dependencyIds: [depId],
  }
  return { depId, targetId, input }
}

function wakeState(connection: InstanceType<typeof Database>, taskId: number) {
  return connection.prepare('SELECT state, failures, next_try_at FROM dependency_wakes WHERE tenant_id = 1 AND workspace_id = 1 AND task_id = ?').get(taskId) as { state: string; failures: number; next_try_at: number }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mc-dependency-wakes-'))
  filename = join(dir, 'mission-control.db')
  db = openDatabase()
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('durable dependency wake scheduler', () => {
  it('creates a scoped durable claim once for one task attempt', () => {
    const { input, targetId } = createFixture()

    expect(registerDependencyWake(db, input)).toBe(true)
    expect(registerDependencyWake(db, input)).toBe(false)
    expect(db.prepare('SELECT COUNT(*) AS count FROM dependency_wakes').get()).toEqual({ count: 1 })
    expect(wakeState(db, targetId).state).toBe('waiting')
  })

  it('does not repeat a committed promotion after restart when its acknowledgement was lost', () => {
    const { input, targetId } = createFixture()
    registerDependencyWake(db, input)
    expect(() => runDependencyWakes(db, 1000, () => { throw new Error('lost acknowledgement') })).toThrow('lost acknowledgement')
    db.close()

    db = openDatabase()
    expect(runDependencyWakes(db, 1001)).toBe(0)
    expect((db.prepare('SELECT status FROM tasks WHERE id = ? AND workspace_id = 1').get(targetId) as { status: string }).status).toBe('assigned')
    expect(wakeState(db, targetId).state).toBe('resumed')
  })

  it('allows only one effective resume across two connections racing the same wake', () => {
    const { input, targetId } = createFixture()
    registerDependencyWake(db, input)
    const second = openDatabase()
    try {
      second.pragma('busy_timeout = 0')
      db.exec('BEGIN IMMEDIATE')
      expect(() => runDependencyWakes(second, 1000)).toThrow(/locked/)
      const firstResume = runDependencyWakes(db, 1000)
      db.exec('COMMIT')
      const secondResume = runDependencyWakes(second, 1000)

      expect(firstResume + secondResume).toBe(1)
      expect((second.prepare('SELECT status FROM tasks WHERE id = ? AND workspace_id = 1').get(targetId) as { status: string }).status).toBe('assigned')
      expect(wakeState(second, targetId).state).toBe('resumed')
    } finally {
      second.close()
    }
  })

  it('does not resume while either scheduler setting is disabled', () => {
    const { input, targetId } = createFixture()
    registerDependencyWake(db, input)
    db.exec("DELETE FROM settings WHERE key = 'general.dependency_wakes'")
    expect(runDependencyWakes(db, 999)).toBe(0)
    db.exec("INSERT INTO settings (key, value) VALUES ('general.dependency_wakes', 'true')")
    db.prepare("INSERT INTO settings (key, value, category) VALUES ('general.task_dispatch', 'false', 'general')").run()

    expect(runDependencyWakes(db, 1000)).toBe(0)
    expect((db.prepare('SELECT status FROM tasks WHERE id = ?').get(targetId) as { status: string }).status).toBe('backlog')
    expect(wakeState(db, targetId).state).toBe('waiting')
  })

  it('keeps an explicitly paused wake parked until the same attempt is resumed', () => {
    const { input, targetId } = createFixture()
    expect(registerDependencyWake(db, input)).toBe(true)
    expect(setDependencyWakePaused(db, input, true)).toBe(true)
    expect(runDependencyWakes(db, 1000)).toBe(0)
    expect(wakeState(db, targetId).state).toBe('paused')
    expect(setDependencyWakePaused(db, input, false)).toBe(true)
    expect(runDependencyWakes(db, 1000)).toBe(1)
    expect(wakeState(db, targetId).state).toBe('resumed')
  })

  it('preserves a human gate and retires a wake after a task is changed', () => {
    const { input, targetId } = createFixture()
    registerDependencyWake(db, input)
    db.prepare("UPDATE tasks SET status = 'awaiting_owner' WHERE id = ? AND workspace_id = 1").run(targetId)

    expect(runDependencyWakes(db, 1000)).toBe(0)
    expect((db.prepare('SELECT status FROM tasks WHERE id = ?').get(targetId) as { status: string }).status).toBe('awaiting_owner')
    expect(wakeState(db, targetId).state).toBe('cancelled')
  })

  it('keeps task and dependency lookups in tenant and workspace scope', () => {
    const { input, targetId } = createFixture()
    db.prepare("INSERT INTO tenants (id, slug, display_name, linux_user, status, openclaw_home, workspace_root) VALUES (2, 'tenant-2', 'Tenant 2', 'tenant2', 'active', '/tmp', '/tmp')").run()
    db.prepare("INSERT INTO workspaces (id, slug, name, tenant_id) VALUES (2, 'other', 'Other', 2)").run()
    db.prepare("INSERT INTO agents (id, name, role, workspace_id) VALUES (20, 'wake-agent', 'worker', 2)").run()
    const otherProject = Number(db.prepare("INSERT INTO projects (workspace_id, name, slug, ticket_prefix) VALUES (2, 'Other', 'other', 'OTHER')").run().lastInsertRowid)
    const foreignDependency = Number(db.prepare("INSERT INTO tasks (title, status, workspace_id, project_id) VALUES ('foreign', 'done', 2, ?)").run(otherProject).lastInsertRowid)
    const foreignTarget = Number(db.prepare("INSERT INTO tasks (title, status, assigned_to, workspace_id, project_id) VALUES ('foreign target', 'backlog', 'wake-agent', 2, ?)").run(otherProject).lastInsertRowid)
    expect(registerDependencyWake(db, { ...input, tenantId: 2 })).toBe(false)
    expect(registerDependencyWake(db, { ...input, dependencyIds: [foreignDependency] })).toBe(false)
    registerDependencyWake(db, input)
    registerDependencyWake(db, { ...input, tenantId: 2, workspaceId: 2, taskId: foreignTarget, dependencyIds: [foreignDependency] })

    expect(runDependencyWakes(db, 1000)).toBe(2)
    expect((db.prepare('SELECT status FROM tasks WHERE id = ?').get(targetId) as { status: string }).status).toBe('assigned')
    expect(wakeState(db, targetId).state).toBe('resumed')
    expect((db.prepare('SELECT state FROM dependency_wakes WHERE tenant_id = 2 AND workspace_id = 2 AND task_id = ?').get(foreignTarget) as { state: string }).state).toBe('resumed')
  })

  it('bounds promotion failures and schedules retries with backoff', () => {
    const { input, targetId } = createFixture()
    registerDependencyWake(db, input)
    db.exec(`
      CREATE TRIGGER reject_wake_promotion
      BEFORE UPDATE OF status ON tasks
      WHEN OLD.title = 'dependent' AND NEW.status = 'assigned'
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END
    `)

    expect(runDependencyWakes(db, 1000)).toBe(0)
    expect(wakeState(db, targetId)).toMatchObject({ state: 'waiting', failures: 1, next_try_at: 1060 })
    expect(runDependencyWakes(db, 1059)).toBe(0)
    expect(runDependencyWakes(db, 1060)).toBe(0)
    expect(wakeState(db, targetId)).toMatchObject({ state: 'waiting', failures: 2, next_try_at: 1180 })
    expect(runDependencyWakes(db, 1180)).toBe(0)
    expect(wakeState(db, targetId)).toMatchObject({ state: 'failed', failures: 3 })
    expect((db.prepare('SELECT status FROM tasks WHERE id = ?').get(targetId) as { status: string }).status).toBe('backlog')
  })

  it('upgrades a populated pre-057 schema without arming existing backlog work', () => {
    db.exec(`
      DROP TRIGGER cancel_dependency_wake;
      DROP TABLE dependency_wakes;
      DELETE FROM schema_migrations WHERE id = '057_dependency_wakes';
    `)
    const { input, targetId } = createFixture()
    runMigrations(db)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(runDependencyWakes(db, 1000)).toBe(0)
    expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(targetId)).toEqual({ status: 'backlog' })
    expect(registerDependencyWake(db, input)).toBe(true)
    expect(runDependencyWakes(db, 1001)).toBe(1)
  })

  it('retires old attempts even after a hold is cleared and recovers a rolled-back promotion', () => {
    const { input, targetId } = createFixture()
    expect(registerDependencyWake(db, input)).toBe(true)
    db.prepare("UPDATE tasks SET status = 'awaiting_owner' WHERE id = ?").run(targetId)
    db.prepare("UPDATE tasks SET status = 'backlog', dispatch_attempts = 1 WHERE id = ?").run(targetId)
    expect(runDependencyWakes(db, 1000)).toBe(0)
    expect(registerDependencyWake(db, { ...input, attemptId: 'stale' })).toBe(false)
    expect(registerDependencyWake(db, { ...input, attemptId: 'next', dispatchAttempts: 1 })).toBe(true)
    db.exec('BEGIN IMMEDIATE')
    expect(runDependencyWakes(db, 1001)).toBe(1)
    db.close()
    db = openDatabase()
    expect(runDependencyWakes(db, 1002)).toBe(1)
    expect(db.prepare("SELECT entity_id FROM activities WHERE type = 'task_dependency_resumed'").all()).toEqual([{ entity_id: targetId }])
  })

  it('keeps migration metadata and schema safe to replay', () => {
    expect(db.prepare("SELECT id FROM schema_migrations WHERE id = '057_dependency_wakes'").get()).toBeDefined()
    const { input, targetId } = createFixture()
    registerDependencyWake(db, input)
    db.prepare("DELETE FROM schema_migrations WHERE id = '057_dependency_wakes'").run()

    expect(() => runMigrations(db)).not.toThrow()
    expect(db.prepare("SELECT id FROM schema_migrations WHERE id = '057_dependency_wakes'").get()).toBeDefined()
    expect(db.prepare('SELECT task_id FROM dependency_wakes WHERE task_id = ?').get(targetId)).toEqual({ task_id: targetId })
  })
})
