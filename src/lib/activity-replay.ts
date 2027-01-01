import type Database from 'better-sqlite3'

export type ReplayKind = 'task' | 'mission'
export interface ReplayEntry {
  source: 'activity' | 'review' | 'run' | 'usage' | 'mission' | 'membership'
  id: string
  taskId: number | null
  at: number | null
  actor: string | null
  decision: string
  route: string | null
  changes: string[]
  costUsd: number | null
  uncertainty: string | null
}

export interface Replay {
  kind: ReplayKind
  id: number
  title: string
  holds: { id: number; state: string }[]
  entries: ReplayEntry[]
  hasMore: boolean
}

type Row = Pick<ReplayEntry, 'source' | 'taskId' | 'at' | 'actor' | 'costUsd'> & {
  id: number | string
  event: string
  payload: string | null
}

function fields(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return {} }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
}

function label(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 180) : null
}

// Project only named evidence. Never return activity descriptions, raw metadata,
// review notes, prompts, session keys or tool payloads to the replay client.
function project(row: Row): ReplayEntry {
  const data = fields(row.payload)
  const entry: ReplayEntry = {
    source: row.source, id: String(row.id), taskId: row.taskId,
    at: typeof row.at === 'number' && Number.isFinite(new Date(row.at).getTime()) ? row.at : null,
    actor: label(row.actor), decision: 'Activity recorded', route: null, changes: [],
    costUsd: typeof row.costUsd === 'number' && Number.isFinite(row.costUsd) && row.costUsd >= 0
      ? row.costUsd : null,
    uncertainty: null,
  }

  if (row.source === 'membership') {
    entry.decision = `Task linked to step ${Number(data.step) + 1}`
    if (data.superseded) entry.changes.push('Previous membership')
    entry.uncertainty = 'Membership does not establish assignment or execution.'
  } else if (row.source === 'mission') {
    entry.decision = `Mission · ${row.event}`
    entry.changes.push(`Version ${data.version}`)
    if (row.event === 'approve') {
      const plan = fields(data.snapshot)
      if (label(plan.goal)) entry.changes.push(`Approved goal · ${label(plan.goal)}`)
      if (Array.isArray(plan.steps)) entry.changes.push(`${plan.steps.length} planned step${plan.steps.length === 1 ? '' : 's'}`)
      if (typeof plan.budgetUsd === 'number') entry.changes.push(`Approved budget · USD ${plan.budgetUsd}`)
      entry.uncertainty = 'Plan approval does not establish execution.'
    }
  } else if (row.source === 'review') {
    entry.decision = `Quality review · ${row.event}`
    entry.uncertainty = 'Reviewer name is supplied with the decision. It does not verify identity or execution.'
  } else if (row.source === 'run') {
    entry.decision = `Run reported · ${row.event}`
    entry.route = [label(data.provider), label(data.model)].filter(Boolean).join(' / ') || null
    if (label(data.outcome)) entry.changes.push(`Reported outcome · ${label(data.outcome)}`)
    if (label(data.commit)) entry.changes.push(`Reported commit · ${label(data.commit)}`)
    entry.uncertainty = data.ended ? 'Reported end time. Outcome is self-reported.'
      : 'Start time only. No end time recorded.'
  } else if (row.source === 'usage') {
    entry.decision = 'Token usage reported'
    entry.route = label(data.model)
    entry.changes.push(`${data.input} input · ${data.output} output tokens`)
    entry.uncertainty = 'Usage may overlap run costs.'
  } else {
    switch (row.event) {
      case 'task_created':
        entry.decision = 'Task created'
        if (label(data.status)) entry.changes.push(`Initial status · ${label(data.status)}`)
        if (label(data.assigned_to)) entry.changes.push(`Assigned to ${label(data.assigned_to)}`)
        break
      case 'task_assigned':
      case 'assignment':
      case 'task_auto_routed': {
        entry.decision = 'Task assigned'
        const assignee = label(data.assigned_to) || label(data.agent)
        if (assignee) entry.changes.push(`Assigned to ${assignee}`)
        entry.uncertainty = 'Acceptance unknown'
        break
      }
      case 'task_updated': {
        entry.decision = 'Task updated'
        const before = fields(data.oldValues)
        const after = fields(data.newValues)
        for (const key of ['status', 'assigned_to', 'priority', 'title']) {
          const oldValue = key === 'status' ? before.status ?? data.oldStatus : before[key]
          const newValue = key === 'status' ? after.status ?? data.newStatus : after[key]
          if (oldValue === undefined || newValue === undefined || oldValue === newValue) continue
          entry.changes.push(`${key.replace('_', ' ')} · ${label(oldValue) ?? '—'} → ${label(newValue) ?? '—'}`)
        }
        if (!entry.changes.length) entry.uncertainty = 'Field changes unavailable'
        break
      }
      case 'task_dispatched':
        entry.decision = 'Dispatch requested'
        if (label(data.agent)) entry.changes.push(`Requested agent · ${label(data.agent)}`)
        entry.uncertainty = 'Acceptance unknown'
        break
      case 'task_deferred_dispatch':
      case 'task_deferred_dispatch_unreconcilable':
        entry.decision = 'Dispatch accepted'
        if (row.event === 'task_deferred_dispatch' && label(data.dispatch_run_id)) {
          entry.changes.push(`Dispatch run · ${label(data.dispatch_run_id)}`)
        }
        entry.uncertainty = row.event === 'task_deferred_dispatch_unreconcilable'
          ? 'No run ID. Manual reconciliation required.' : 'Completion unknown'
        break
      case 'task_dispatch_failed':
        entry.decision = 'Dispatch failed'
        entry.uncertainty = 'Execution unknown'
        break
      case 'task_agent_completed':
        entry.decision = 'Agent response recorded'
        entry.uncertainty = 'Awaiting review at this point'
        if (typeof data.response_length === 'number') entry.changes.push(`${data.response_length} characters`)
        break
    }
  }
  return entry
}

const missionEvents = `
  UNION ALL
  SELECT 'mission', e.id, NULL, e.created_at * 1000, e.actor, NULL, e.action,
         json_object('version', e.version, 'snapshot', e.plan_snapshot)
  FROM mission_events e WHERE e.workspace_id = @workspace AND e.mission_id = @id
  UNION ALL
  SELECT 'membership', m.task_id, t.id, m.created_at * 1000, NULL, NULL, 'linked',
         json_object('step', m.step_index, 'superseded', m.superseded_at IS NOT NULL)
  FROM mission_tasks m JOIN scoped t ON t.id = m.task_id
  WHERE m.workspace_id = @workspace AND m.mission_id = @id`

// A single workspace-scoped set drives all joins. Text run IDs must match the
// canonical task ID exactly. No prefix, session, actor or time-based attribution.
export function readReplay(db: Database.Database, workspace: number, kind: ReplayKind, id: number, offset: number): Replay | null {
  const args = { workspace, id }
  const mission = kind === 'mission'
  // The separate Mission Mode migration owns these tables, including recovery.
  if (mission && !db.prepare(`SELECT 1 FROM pragma_table_info('mission_tasks')
      WHERE name = 'superseded_at'
        AND EXISTS (SELECT 1 FROM pragma_table_info('mission_events') WHERE name = 'plan_snapshot')
        AND (SELECT count(*) FROM sqlite_schema WHERE type = 'table'
             AND name IN ('missions', 'mission_events')) = 2`).get()) {
    return null
  }
  const subject = db.prepare(mission
    ? 'SELECT goal AS title FROM missions WHERE workspace_id = @workspace AND id = @id'
    : 'SELECT title FROM tasks WHERE workspace_id = @workspace AND id = @id'
  ).get(args) as { title: string } | undefined
  if (!subject) return null

  const scope = mission
    ? `SELECT t.id, t.status, t.metadata, m.created_at AS linked, m.superseded_at AS removed
       FROM mission_tasks m JOIN tasks t
         ON t.workspace_id = m.workspace_id AND t.id = m.task_id
       WHERE m.workspace_id = @workspace AND m.mission_id = @id`
    : 'SELECT id, status, metadata, NULL AS linked, NULL AS removed FROM tasks WHERE workspace_id = @workspace AND id = @id'

  const holds = db.prepare(`WITH scoped AS (${scope})
    SELECT id, json_extract(metadata, '$.async_state') AS state FROM scoped
    WHERE removed IS NULL AND status = 'awaiting_owner' AND json_valid(metadata)
      AND json_extract(metadata, '$.async_reconciliation') = 'manual_required'
      AND json_extract(metadata, '$.async_state') IN ('unconfirmed', 'confirmed_late')`
  ).all(args) as Replay['holds']

  // Reviews have their own durable row. Omit their mirrored activity events.
  // Keep usage separate from run costs: the two can describe the same work.
  const rows = db.prepare(`WITH scoped AS (${scope}), timeline AS (
    SELECT 'activity' AS source, a.id, t.id AS taskId, a.created_at * 1000 AS at,
           a.actor, NULL AS costUsd, a.type AS event, a.data AS payload
    FROM scoped t JOIN activities a ON a.entity_type = 'task' AND a.entity_id = t.id
    WHERE a.workspace_id = @workspace AND a.type IN (
      'task_created', 'task_updated', 'task_assigned', 'assignment', 'task_auto_routed',
      'task_dispatched', 'task_deferred_dispatch', 'task_deferred_dispatch_unreconcilable',
      'task_dispatch_failed', 'task_agent_completed')
    UNION ALL
    SELECT 'review', q.id, t.id, q.created_at * 1000, q.reviewer, NULL, q.status, NULL
    FROM scoped t JOIN quality_reviews q ON q.task_id = t.id WHERE q.workspace_id = @workspace
    UNION ALL
    SELECT 'run', r.id, t.id, unixepoch(coalesce(r.ended_at, r.started_at), 'subsec') * 1000,
           coalesce(r.agent_name, r.agent_id), r.cost_usd, r.status,
           json_object('provider', r.provider, 'model', r.model, 'outcome', r.outcome,
                       'commit', r.git_commit, 'ended', r.ended_at IS NOT NULL)
    FROM scoped t JOIN runs r ON r.task_id = CAST(t.id AS TEXT) WHERE r.workspace_id = @workspace
    UNION ALL
    SELECT 'usage', u.id, t.id, u.created_at * 1000, u.agent_name, u.cost_usd, 'usage',
           json_object('model', u.model, 'input', u.input_tokens, 'output', u.output_tokens)
    FROM scoped t JOIN token_usage u ON u.task_id = t.id WHERE u.workspace_id = @workspace
    ${mission ? missionEvents : ''}
  ) SELECT * FROM timeline
    ${mission ? `WHERE taskId IS NULL OR source = 'membership' OR EXISTS (
      SELECT 1 FROM scoped s WHERE s.id = timeline.taskId
        AND timeline.at >= s.linked * 1000
        AND (s.removed IS NULL OR timeline.at < s.removed * 1000)
    )` : ''}
    ORDER BY at IS NULL, at, source, id LIMIT 101 OFFSET @offset`
  ).all({ ...args, offset }) as Row[]

  return { kind, id, title: subject.title, holds, entries: rows.slice(0, 100).map(project), hasMore: rows.length > 100 }
}
