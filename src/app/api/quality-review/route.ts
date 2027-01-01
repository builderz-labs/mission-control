import { prepareTaskDecision } from '@/lib/task-decision'
import type { Task } from '@/lib/db'
import { NextRequest, NextResponse } from 'next/server'
import { getDatabase, db_helpers } from '@/lib/db'
import { requireRole } from '@/lib/auth'
import { requireAgentTaskAccess, isConfinedAgent, denyConfinedAgent } from '@/lib/enforcement/workspace-scope'
import { validateBody, qualityReviewSchema } from '@/lib/validation'
import { mutationLimiter } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { eventBus } from '@/lib/event-bus'

export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    const db = getDatabase()
    const { searchParams } = new URL(request.url)
    const workspaceId = auth.user.workspace_id ?? 1;
    const taskIdsParam = searchParams.get('taskIds')
    const taskId = parseInt(searchParams.get('taskId') || '')

    if (taskIdsParam) {
      const ids = taskIdsParam
        .split(',')
        .map((id) => parseInt(id.trim()))
        .filter((id) => !Number.isNaN(id))

      if (ids.length === 0) {
        return NextResponse.json({ error: 'taskIds must include at least one numeric id' }, { status: 400 })
      }

      const placeholders = ids.map(() => '?').join(',')
      const ownOnly = isConfinedAgent(auth.user) ? [auth.user.agent_name] : []
      const rows = db.prepare(`
        SELECT * FROM quality_reviews
        WHERE task_id IN (${placeholders}) AND workspace_id = ?${ownOnly.length
          ? ' AND task_id IN (SELECT id FROM tasks WHERE assigned_to = ?)'
          : ''}
        ORDER BY task_id ASC, created_at DESC
      `).all(...ids, workspaceId, ...ownOnly) as Array<{ task_id: number; reviewer?: string; status?: string; created_at?: number }>

      const byTask: Record<number, { status?: string; reviewer?: string; created_at?: number } | null> = {}
      for (const id of ids) {
        byTask[id] = null
      }

      for (const row of rows) {
        const existing = byTask[row.task_id]
        if (!existing || (row.created_at || 0) > (existing.created_at || 0)) {
          byTask[row.task_id] = { status: row.status, reviewer: row.reviewer, created_at: row.created_at }
        }
      }

      return NextResponse.json({ latest: byTask })
    }

    if (isNaN(taskId)) {
      return NextResponse.json({ error: 'taskId is required' }, { status: 400 })
    }
    if (isConfinedAgent(auth.user)) {
      const task = db.prepare('SELECT assigned_to FROM tasks WHERE id = ? AND workspace_id = ?')
        .get(taskId, workspaceId) as { assigned_to?: string | null } | undefined
      const taskDeny = requireAgentTaskAccess(auth.user, task?.assigned_to ?? null)
      if (taskDeny) return taskDeny
    }

    const reviews = db.prepare(`
      SELECT * FROM quality_reviews
      WHERE task_id = ? AND workspace_id = ?
      ORDER BY created_at DESC
      LIMIT 10
    `).all(taskId, workspaceId)

    return NextResponse.json({ reviews })
  } catch (error) {
    logger.error({ err: error }, 'GET /api/quality-review error')
    return NextResponse.json({ error: 'Failed to fetch quality reviews' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const agentDeny = denyConfinedAgent(auth.user, 'submit quality reviews')
  if (agentDeny) return agentDeny

  const rateCheck = mutationLimiter(request)
  if (rateCheck) return rateCheck

  try {
    const validated = await validateBody(request, qualityReviewSchema)
    if ('error' in validated) return validated.error
    const { taskId, reviewer, status, notes } = validated.data

    const db = getDatabase()
    const workspaceId = auth.user.workspace_id ?? 1;

    const result = db.transaction(() => {
      const task = db.prepare('SELECT * FROM tasks WHERE id = ? AND workspace_id = ?')
        .get(taskId, workspaceId) as Task | undefined
      if (!task) return { error: 'Task not found', status: 404 }
      const decision = prepareTaskDecision(db, task, auth.user, 'task_review', validated.data.decision, validated.data)
      if (!('record' in decision)) return decision
      if (task.status === 'done' && (status !== 'approved' || validated.data.decision)) {
        return { error: 'Task already completed.', status: 409 }
      }
      if (task.status === 'awaiting_owner') {
        return { error: 'Resume the task before submitting a review.', status: 409 }
      }

      const review = db.prepare(`
        INSERT INTO quality_reviews (task_id, reviewer, status, notes, workspace_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(taskId, reviewer, status, notes, workspaceId, decision.now)

      if (status === 'approved') {
        db.prepare(`
          UPDATE tasks SET status = 'done', updated_at = ?,
            completed_at = CASE WHEN status = 'done' THEN completed_at ELSE COALESCE(completed_at, ?) END
          WHERE id = ? AND workspace_id = ?
        `).run(decision.now, decision.now, taskId, workspaceId)
      } else {
        db.prepare('UPDATE tasks SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
          .run('in_progress', `Quality review rejected by ${reviewer}: ${notes}`, decision.now, taskId, workspaceId)
      }
      return { task, receipt: decision.record(Number(review.lastInsertRowid)), replayed: false } as const
    }).immediate()
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status })

    const response = { success: true, id: result.receipt.review_id, receipt: result.receipt, replayed: result.replayed }
    if (result.replayed) return NextResponse.json(response)

    db_helpers.logActivity(
      'quality_review',
      'task',
      taskId,
      auth.user.username,
      `Quality review ${status} for task: ${result.task.title}`,
      { reviewer, status, notes },
      workspaceId
    )

    eventBus.broadcast('task.status_changed', {
      workspace_id: workspaceId,
      id: taskId,
      status: status === 'approved' ? 'done' : 'in_progress',
      previous_status: result.task.status,
      updated_at: result.receipt.decided_at,
    })

    return NextResponse.json(response)
  } catch (error) {
    logger.error({ err: error }, 'POST /api/quality-review error')
    return NextResponse.json({ error: 'Failed to create quality review' }, { status: 500 })
  }
}
