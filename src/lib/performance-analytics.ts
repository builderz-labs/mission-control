import type Database from 'better-sqlite3'
import { MODEL_CATALOG, getDispatchModelId } from './models'
import { agentConstraint } from './provider-recommendation'

type Task = {
  id: number
  status: string
  created_at: number
  completed_at: number | null
  retry_count: number | null
  outcome: string | null
  has_error: number
}

type Receipt = {
  id: string
  task: number
  provider: string | null
  model: string | null
  status: string
  outcome: string | null
  started_at: string
  ended_at: string | null
  cost_usd: number | null
}

type Observation = {
  task: Task
  cost: number | null
  model: typeof MODEL_CATALOG[number] | undefined
  lastEnd: number | null
  availableThen: boolean
}

function observe(task: Task, receipts: Receipt[], now: number): Observation {
  const unknown = { task, cost: null, model: undefined, lastEnd: null, availableThen: false }
  if (!receipts.length || task.retry_count === null || receipts.length !== task.retry_count + 1) return unknown

  // Run IDs are primary keys. run_hash describes configuration and can repeat
  // on genuine attempts. With overlapping receipts we can't distinguish
  // duplicate submissions or parent totals from independent charges.
  const sorted = receipts.map(run => ({
    run, start: Date.parse(run.started_at), end: Date.parse(run.ended_at ?? ''),
  })).sort((a, b) => a.start - b.start)
  let previous = -Infinity
  let previousStart = -Infinity
  let cost: number | null = 0
  const models = new Set<typeof MODEL_CATALOG[number] | undefined>()
  for (const { run, start, end } of sorted) {
    if (!run.id?.trim() || !Number.isFinite(start) || !Number.isFinite(end) || start < task.created_at * 1000 ||
        end < start || end >= (Math.min(task.completed_at ?? now, now) + 1) * 1000 ||
        start < previous || start === previousStart ||
        !['completed', 'failed', 'cancelled', 'timeout'].includes(run.status)) return unknown
    previous = end
    previousStart = start
    const usd = run.cost_usd
    cost = cost !== null && typeof usd === 'number' && usd >= 0 && Number.isFinite(cost + usd)
      ? cost + usd : null
    models.add(MODEL_CATALOG.find(m => m.provider === run.provider &&
      (m.name === run.model || getDispatchModelId(m) === run.model)))
  }
  const last = sorted[sorted.length - 1].run
  return {
    task, cost, model: models.size === 1 ? [...models][0] : undefined,
    lastEnd: previous, availableThen: last.status === 'completed' && last.outcome === 'success',
  }
}

function summarize(rows: Observation[], now: number) {
  const outcomes = { success: 0, failed: 0, abandoned: 0, partial: 0, unknown: 0 }
  const times: number[] = []
  let retries = 0, retrySamples = 0, interventions = 0, costSamples = 0, mean = 0
  for (const { task, cost } of rows) {
    const { outcome, retry_count: count, completed_at: end } = task
    if (outcome === 'success' || outcome === 'failed' || outcome === 'partial' || outcome === 'abandoned') {
      outcomes[outcome]++
    } else outcomes.unknown++
    if (count !== null && Number.isSafeInteger(count) && count >= 0) {
      retries += count
      retrySamples++
    }
    if ((count ?? 0) > 0 || task.has_error || ['failed', 'partial', 'abandoned'].includes(outcome ?? '')) {
      interventions++
    }
    if (end !== null && end >= task.created_at && end <= now) times.push(end - task.created_at)
    if (cost !== null) mean += (cost - mean) / ++costSamples
  }
  times.sort((a, b) => a - b)
  const middle = Math.floor(times.length / 2)
  return {
    ...outcomes, samples: rows.length, retries, retrySamples, interventions,
    latencySamples: times.length,
    medianSeconds: times.length ? (times[middle] + times[Math.floor((times.length - 1) / 2)]) / 2 : null,
    costSamples, meanUsd: costSamples ? mean : null,
  }
}

type Agent = { id: number; name: string; runtime_type: string | null; config: string | null }

export function readPerformance(db: Database.Database, workspace: number, days: number, now: number) {
  const start = now - days * 86400
  const scope = [workspace, start, now]
  const tasks = db.prepare(`
    SELECT id, status, created_at, completed_at, outcome, retry_count,
      length(trim(coalesce(error_message, ''))) > 0 AS has_error
    FROM tasks WHERE workspace_id = ? AND created_at BETWEEN ? AND ?
  `).all(...scope) as Task[]
  const receipts = new Map<number, Receipt[]>()
  const runs = db.prepare(`
    SELECT t.id AS task, r.id, r.provider, r.model, r.status, r.outcome,
      r.started_at, r.ended_at, r.cost_usd
    FROM tasks t JOIN runs r ON r.workspace_id = t.workspace_id AND r.task_id = CAST(t.id AS TEXT)
      AND r.agent_name = t.assigned_to AND length(trim(t.assigned_to)) > 0
      AND (r.agent_id = t.assigned_to OR EXISTS (
        SELECT 1 FROM agents a WHERE a.workspace_id = t.workspace_id AND a.name = t.assigned_to
          AND CAST(a.id AS TEXT) = r.agent_id
      ))
    WHERE t.workspace_id = ? AND t.created_at BETWEEN ? AND ? AND t.status = 'done'
  `).iterate(...scope) as Iterable<Receipt>
  for (const run of runs) {
    const list = receipts.get(run.task) ?? []
    list.push(run)
    receipts.set(run.task, list)
  }
  const completed = tasks.filter(task => task.status === 'done')
    .map(task => observe(task, receipts.get(task.id) ?? [], now))
  const providers = MODEL_CATALOG.flatMap(model => {
    const rows = completed.filter(row => row.model === model)
    if (!rows.length) return []
    const latest = rows.reduce((a, b) => (a.lastEnd ?? 0) > (b.lastEnd ?? 0) ? a : b)
    return [{
      name: model.name, inputs: model.inputModalities ?? ['text'],
      recentSuccess: latest.availableThen && (latest.lastEnd ?? 0) >= (now - 86400) * 1000,
      ...summarize(rows, now),
    }]
  })
  const agents = db.prepare(`
    SELECT id, name, runtime_type, config FROM agents WHERE workspace_id = ? AND hidden = 0 ORDER BY name
  `).all(workspace) as Agent[]
  return {
    start, now, total: tasks.length, completed: completed.length, metrics: summarize(completed, now),
    ambiguous: completed.filter(row => row.lastEnd === null && receipts.has(row.task.id)).length,
    attributed: completed.filter(row => row.model).length, providers,
    agents: agents.map(agent => ({ id: agent.id, name: agent.name, constraint: agentConstraint(agent) })),
  }
}

export type PerformanceReport = ReturnType<typeof readPerformance>
