import type Database from 'better-sqlite3'

export interface WakeKey {
  tenantId: number
  workspaceId: number
  taskId: number
  attemptId: string
}

export type ReceiptKey = WakeKey | (Omit<WakeKey, 'attemptId'> & { dispatchAttempts: number })

export interface Registration extends WakeKey {
  dispatchAttempts: number
  dependencyIds: number[]
}

// Only pristine backlog work can opt in. Never infer permission from task
// metadata, comments, a worker's error text or an external completion signal.
const eligible = `
  JOIN tasks t ON t.id = q.task_id AND t.workspace_id = q.workspace_id
    AND t.dispatch_attempts = q.dispatch_attempts
  JOIN workspaces w ON w.id = t.workspace_id AND w.tenant_id = q.tenant_id
  JOIN tenants tenant ON tenant.id = w.tenant_id AND tenant.status = 'active'
  JOIN agents a ON a.workspace_id = t.workspace_id AND a.name = t.assigned_to
  WHERE w.isolation = 'shared' AND t.status = 'backlog'
    AND t.error_message IS NULL AND t.completed_at IS NULL
    AND (t.metadata IS NULL OR t.metadata = '{}')
    AND a.hidden = 0 AND a.status NOT IN ('paused','disabled')
    AND CASE WHEN a.config IS NULL THEN 1 WHEN json_valid(a.config) THEN
      lower(coalesce(json_extract(a.config, '$.dispatchModel'), '')) NOT IN ('manual','external','none')
      ELSE 0 END
    AND (t.project_id IS NULL OR EXISTS (
      SELECT 1 FROM projects p WHERE p.id = t.project_id
        AND p.workspace_id = t.workspace_id AND p.status = 'active'
    ))
`

/** Trusted local scheduler input only. The caller supplies one stable identity
 * per parked attempt, reused on redelivery, never a new ID per signal. */
export function registerDependencyWake(db: Database.Database, input: Registration): boolean {
  const { tenantId, workspaceId, taskId, attemptId, dispatchAttempts, dependencyIds } = input
  if (!attemptId.trim() || !dependencyIds.length || dependencyIds.length > 100 ||
      dependencyIds.some(id => !Number.isSafeInteger(id) || id <= 0 || id === taskId)) return false

  return db.prepare(`
    WITH q(tenant_id, workspace_id, task_id, attempt_id, dispatch_attempts, dependency_ids)
      AS (VALUES (?, ?, ?, ?, ?, ?))
    INSERT INTO dependency_wakes (tenant_id, workspace_id, task_id, attempt_id, dispatch_attempts, dependency_ids)
    SELECT q.* FROM q ${eligible}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(q.dependency_ids) dep
        LEFT JOIN tasks d ON d.id = dep.value AND d.workspace_id = t.workspace_id AND d.project_id IS t.project_id
        WHERE d.id IS NULL
      )
    ON CONFLICT DO NOTHING
  `).run(tenantId, workspaceId, taskId, attemptId, dispatchAttempts, JSON.stringify([...new Set(dependencyIds)])).changes === 1
}

/** Read the original request and receipt after an uncertain registration or
 * assignment. A conflicting delivery must never replace the stored inputs. */
export function readDependencyWake(db: Database.Database, key: ReceiptKey) {
  const byId = 'attemptId' in key
  const row = db.prepare(`
    SELECT attempt_id AS attemptId, dispatch_attempts AS dispatchAttempts, dependency_ids, state, failures,
           next_try_at AS nextTryAt, resumed_at AS resumedAt
    FROM dependency_wakes
    WHERE tenant_id = ? AND workspace_id = ? AND task_id = ?
      AND ${byId ? 'attempt_id' : 'dispatch_attempts'} = ?
  `).get(key.tenantId, key.workspaceId, key.taskId, byId ? key.attemptId : key.dispatchAttempts) as {
    attemptId: string
    dispatchAttempts: number
    dependency_ids: string
    state: 'waiting' | 'paused' | 'resumed' | 'failed' | 'cancelled'
    failures: number
    nextTryAt: number
    resumedAt: number | null
  } | undefined
  if (!row) return null
  const { dependency_ids, ...receipt } = row
  return { ...receipt, dependencyIds: JSON.parse(dependency_ids) as number[] }
}

export function setDependencyWakePaused(db: Database.Database, key: WakeKey, paused: boolean): boolean {
  return db.prepare(`
    UPDATE dependency_wakes SET state = ?
    WHERE tenant_id = ? AND workspace_id = ? AND task_id = ? AND attempt_id = ? AND state = ?
  `).run(paused ? 'paused' : 'waiting', key.tenantId, key.workspaceId, key.taskId, key.attemptId,
    paused ? 'waiting' : 'paused').changes === 1
}

interface Assignment {
  id: number
  workspace_id: number
  assigned_to: string
}

/**
 * The durable effect is assignment, never a provider call. BEGIN IMMEDIATE
 * serializes competing ticks with pauses. Commit the receipt and assignment
 * together so a lost response needs only another scan of waiting rows.
 */
export function runDependencyWakes(
  db: Database.Database,
  now = Math.floor(Date.now() / 1000),
  onAssigned?: (task: Assignment) => void,
): number {
  const assignments = db.transaction(() => {
    if (!db.prepare(`
      SELECT 1 FROM settings WHERE key = 'general.dependency_wakes' AND value = 'true'
        AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'general.task_dispatch' AND value != 'true')
    `).get()) return []

    const ready = db.prepare(`
      SELECT q.rowid AS id, q.task_id, q.workspace_id, q.failures, t.assigned_to
      FROM dependency_wakes q ${eligible}
        AND q.state = 'waiting' AND q.next_try_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM json_each(q.dependency_ids) dep
          LEFT JOIN tasks d ON d.id = dep.value AND d.workspace_id = t.workspace_id
            AND d.project_id IS t.project_id AND d.status = 'done'
          WHERE d.id IS NULL
        )
      ORDER BY q.next_try_at, q.rowid LIMIT 32
    `).all(now) as Array<{ id: number; task_id: number; workspace_id: number; failures: number; assigned_to: string }>

    const claim = db.prepare(`
      UPDATE dependency_wakes SET state = 'resumed', resumed_at = ? WHERE rowid = ? AND state = 'waiting'
    `)
    const assign = db.prepare(`
      UPDATE tasks SET status = 'assigned', updated_at = ?
      WHERE id = ? AND workspace_id = ? AND status = 'backlog'
    `)
    const resume = db.transaction((row: typeof ready[number]) => {
      if (!claim.run(now, row.id).changes) return 0
      if (!assign.run(now, row.task_id, row.workspace_id).changes) throw new Error('Assignment declined')
      db.prepare(`
        INSERT INTO activities (type, entity_type, entity_id, actor, description, workspace_id, created_at)
        VALUES ('task_dependency_resumed', 'task', ?, 'scheduler', 'All task dependencies completed', ?, ?)
      `).run(row.task_id, row.workspace_id, now)
      return 1
    })
    const resumed: Assignment[] = []
    for (const row of ready) {
      try {
        if (resume(row)) resumed.push({ id: row.task_id, workspace_id: row.workspace_id, assigned_to: row.assigned_to })
      } catch (error) {
        // Only retry a proven rollback of the inner savepoint. Never replay
        // an ambiguous commit or consume the provider's dispatch budget.
        if (!db.inTransaction) throw error
        db.prepare(`
          UPDATE dependency_wakes SET failures = failures + 1, next_try_at = ?,
            state = CASE WHEN failures >= 2 THEN 'failed' ELSE 'waiting' END
          WHERE rowid = ? AND state = 'waiting'
        `).run(now + 60 * 2 ** row.failures, row.id)
      }
    }
    return resumed
  }).immediate()
  if (onAssigned) assignments.forEach(onAssigned)
  return assignments.length
}
