import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { User } from './auth'
import type { Task } from './db'
import type { TaskDecision } from './validation'

type Receipt = { actor: string; decided_at: number; review_id?: number }

// Call within the same IMMEDIATE transaction as the state change. Keep the
// operator identity separate from the reviewer label (for example, 'aegis').
export function prepareTaskDecision(
  db: Database.Database, task: Task, user: User, action: 'task_retry' | 'task_review',
  decision: TaskDecision | undefined, payload: unknown,
): { error: string; status: 409 } | { replayed: true; receipt: Receipt } | { now: number; record: (reviewId?: number) => Receipt } {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  if (decision) {
    const prior = db.prepare(`
      SELECT actor, actor_id, created_at, detail FROM audit_log
      WHERE workspace_id = ? AND action = ? AND target_type = 'task' AND target_id = ?
        AND json_extract(detail, '$.request_id') = ?
      ORDER BY id DESC LIMIT 1
    `).get(task.workspace_id, action, task.id, decision.id) as
      { actor: string; actor_id: number; created_at: number; detail: string } | undefined
    if (prior) {
      const detail = JSON.parse(prior.detail)
      if (prior.actor_id !== user.id || prior.actor !== user.username || detail.digest !== digest) {
        return { error: 'Decision ID already used.', status: 409 } as const
      }
      const receipt: Receipt = { actor: prior.actor, decided_at: prior.created_at, review_id: detail.review_id }
      return { replayed: true, receipt } as const
    }
    const metadata = task.metadata ? JSON.parse(task.metadata) : null
    if (task.status !== decision.status || task.updated_at !== decision.updated_at ||
        (task.assigned_to ?? null) !== decision.assigned_to || (metadata?.dispatch_claim ?? null) !== decision.claim ||
        (metadata?.decision_revision ?? null) !== (decision.revision ?? null)) {
      return { error: 'Task changed. Refresh before deciding again.', status: 409 } as const
    }
  }

  const { now } = db.prepare('SELECT unixepoch() AS now').get() as { now: number }
  return {
    now,
    record(review_id?: number): Receipt {
      const audit = db.prepare(`
        INSERT INTO audit_log (action, actor, actor_id, target_type, target_id, detail, workspace_id, created_at)
        VALUES (?, ?, ?, 'task', ?, ?, ?, ?)
      `).run(action, user.username, user.id, task.id,
        JSON.stringify({ request_id: decision?.id, digest, review_id }), task.workspace_id, now)
      // A review can leave and return to the same status in one clock tick.
      db.prepare(`
        UPDATE tasks SET metadata = json_set(COALESCE(metadata, '{}'), '$.decision_revision', ?)
        WHERE id = ? AND workspace_id = ?
      `).run(String(audit.lastInsertRowid), task.id, task.workspace_id)
      return { actor: user.username, decided_at: now, review_id }
    },
  }
}
