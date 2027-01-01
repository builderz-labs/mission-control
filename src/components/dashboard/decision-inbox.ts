import { z } from 'zod'
import { apiFetch } from '@/lib/api-client'

const id = z.number().int().positive().lt(Number.MAX_SAFE_INTEGER)
const task = z.object({
  id, workspace_id: id, project_id: id.nullish(), project_name: z.string().nullish(),
  title: z.string(), assigned_to: z.string().nullish(), updated_at: z.number().nullish(),
  status: z.enum(['backlog', 'inbox', 'assigned', 'awaiting_owner', 'in_progress', 'review', 'quality_review', 'failed', 'done']),
  tags: z.array(z.string()).optional(),
})
const board = z.object({ tasks: z.array(task).max(50), total: z.number().int().nonnegative() })
const handoffs = z.object({
  workspace_id: id, more: z.boolean(),
  decisions: z.array(z.object({
    thread: id, turn: id, state: z.literal('approval'), created: id, expires: id,
  })).max(100),
})
const missions = z.object({
  workspace_id: id, canEdit: z.boolean(),
  missions: z.array(z.object({
    id, goal: z.string(), status: z.enum(['draft', 'approved', 'active', 'paused', 'completed']),
    updated_at: z.number().nullish(),
  })).max(100),
})

export type InboxRow = {
  href: string
  reference: string
  title: string
  action: string
  context: string
  destination: 'Tasks' | 'Chat' | 'Missions'
  timestamp?: number | null
  expires?: number
}

type Source = { rows: InboxRow[]; more?: boolean }
type Board = Source & { coverage: string; total: number; loaded: number; running: number; holds: number; reviews: number; failed: number }
export type Inbox = { board?: Board; chat?: Source; missions?: Source; readAt: number }

function boardSource(raw: unknown, workspace: number, project?: number): Board {
  const { tasks, total } = board.parse(raw)
  if (tasks.length > total || (tasks.length === 0 && total > 0) || new Set(tasks.map(t => t.id)).size !== tasks.length ||
      tasks.some(t => t.workspace_id !== workspace || (project !== undefined && t.project_id !== project))) {
    throw new Error('Invalid board scope or page')
  }
  const rows: InboxRow[] = []
  const holds = tasks.filter(t => t.status === 'awaiting_owner').length
  const reviews = tasks.filter(t => t.status === 'review' || t.status === 'quality_review').length
  const failed = tasks.filter(t => t.status === 'failed').length
  const running = tasks.filter(t => t.status === 'in_progress').length
  const now = Date.now() / 1000
  const time = (t: z.infer<typeof task>) => t.updated_at && t.updated_at > 0 && t.updated_at <= now ? t.updated_at : Infinity
  // Only an explicit task tag marks a clarification. Free text and presence carry no authority.
  const order = ['awaiting_owner', 'failed', 'review', 'quality_review', 'in_progress', 'assigned', 'inbox', 'backlog']
  for (const t of tasks.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || time(a) - time(b) || a.id - b.id)) {
    if (t.status === 'done') continue
    const tagged = t.tags?.some(tag => tag.trim().toLowerCase() === 'clarification')
    const action = t.status === 'awaiting_owner' ? 'Awaiting owner'
      : t.status === 'failed' ? 'Inspect failure'
      : t.status === 'review' ? 'Review task'
      : t.status === 'quality_review' ? 'Quality review' : ''
    if (!action && !tagged) continue
    const projectLabel = t.project_id ? `${t.project_name || 'Project'} #${t.project_id}` : 'Project unknown'
    rows.push({
      href: `/tasks?taskId=${t.id}`, reference: `task #${t.id}`, title: `${t.title} #${t.id}`,
      action: [action, tagged && 'Clarification requested'].filter(Boolean).join(' · '),
      context: `${projectLabel} · Assignee ${t.assigned_to || 'unknown'}`,
      destination: 'Tasks', timestamp: t.updated_at,
    })
  }
  return { rows, total, loaded: tasks.length, holds, reviews, failed, running, coverage: `${tasks.length} of ${total} tasks` }
}

function chatSource(raw: unknown, workspace: number): Source {
  const result = handoffs.parse(raw)
  if (result.workspace_id !== workspace || new Set(result.decisions.map(t => t.turn)).size !== result.decisions.length) throw new Error('Invalid chat scope')
  const rows: InboxRow[] = []
  for (const { thread, turn, created, expires } of result.decisions) {
    if (created > Date.now() / 1000 || expires !== created + 86400) throw new Error('Invalid handoff time')
    rows.push({
      href: `/chat?thread=${thread}&turn=${turn}`, reference: `turn #${turn}`,
      title: `Thread #${thread} · Turn #${turn}`, action: 'Review handoff approval',
      destination: 'Chat', context: 'Your threads · All projects', timestamp: created, expires,
    })
  }
  return { rows: rows.sort((a, b) => Number(a.expires) - Number(b.expires)), more: result.more }
}

function missionSource(raw: unknown, workspace: number): Source {
  const result = missions.parse(raw)
  if (result.workspace_id !== workspace || !result.canEdit || new Set(result.missions.map(m => m.id)).size !== result.missions.length) throw new Error('Mission review unavailable')
  const rows: InboxRow[] = []
  for (const m of result.missions) {
    if (m.status === 'active' || m.status === 'completed') continue
    rows.push({
      href: `/missions?mission=${m.id}`, reference: `mission #${m.id}`, title: `${m.goal} #${m.id}`,
      action: m.status === 'draft' ? 'Review draft' : m.status === 'approved' ? 'Review start' : 'Review resumption',
      destination: 'Missions', context: 'Workspace · All projects', timestamp: m.updated_at,
    })
  }
  return { rows }
}

export async function readInbox(workspace: number, project: number | undefined, operator: boolean, signal: AbortSignal): Promise<Inbox> {
  const options = { signal, cache: 'no-store' as const }
  // The board only resolves IDs on its first page. Its GET can reconcile deferred completions.
  const url = project === undefined ? '/api/tasks' : `/api/tasks?project_id=${project}`
  const readAt = Date.now()
  const [tasks, chat, plans] = await Promise.allSettled([
    apiFetch(url, options).then(raw => boardSource(raw, workspace, project)),
    operator ? apiFetch('/api/chat/threads?decisions=1', options).then(raw => chatSource(raw, workspace)) : undefined,
    operator ? apiFetch('/api/missions?decisions=1', options).then(raw => missionSource(raw, workspace)) : undefined,
  ])
  return {
    board: tasks.status === 'fulfilled' ? tasks.value : undefined,
    chat: chat.status === 'fulfilled' ? chat.value : undefined,
    missions: plans.status === 'fulfilled' ? plans.value : undefined,
    readAt,
  }
}
