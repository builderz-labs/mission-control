import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { denyConfinedAgent } from '@/lib/enforcement/workspace-scope'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'
import { previewDispatch } from '@/lib/task-dispatch'

const preview = z.object({
  taskId: z.number().int().positive().optional(),
  primary: z.string().max(200).optional(),
  dispatchModel: z.string().max(200).optional(),
  dispatchRuntime: z.enum(['auto', 'openclaw', 'direct', 'codex']).optional(),
  dispatchEffort: z.enum(['', 'low', 'medium', 'high']).optional(),
}).strict()

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const denied = denyConfinedAgent(auth.user, 'preview host dispatch') ||
    denyUnscopedResourceForStrictWorkspace(auth.user, 'host_administration', new URL(request.url).pathname)
  if (denied) return denied
  const body = preview.safeParse(await request.json().catch(() => null))
  if (!body.success) return NextResponse.json({ error: 'Invalid preview settings' }, { status: 400 })
  const { id } = await params
  const db = getDatabase()
  const workspace = auth.user.workspace_id ?? 1
  const agent = db.prepare('SELECT name, config, runtime_type FROM agents WHERE id = ? AND workspace_id = ?')
    .get(id, workspace) as { name: string; config: string | null; runtime_type: string | null } | undefined
  if (!agent) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  const { taskId, primary, ...draft } = body.data
  const task = taskId ? db.prepare(`
    SELECT title, description, priority, estimated_hours, json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.target_session') AS target
    FROM tasks WHERE id = ? AND workspace_id = ? AND assigned_to = ?
  `).get(taskId, workspace, agent.name) as { title: string; description: string; priority: string; estimated_hours: number; target: unknown } | undefined : { title: '', target: null }
  if (!task) return NextResponse.json({ error: 'Task not found' }, { status: 404 })
  let config
  try { config = JSON.parse(agent.config || '{}') } catch {
    return NextResponse.json({ error: 'Invalid saved agent configuration' }, { status: 422 })
  }
  // The full Models draft previews the result after operator confirmation.
  if (config?._dispatchConflict && draft.dispatchRuntime && draft.dispatchModel !== undefined && primary !== undefined) {
    delete config._dispatchConflict
  }
  const route = previewDispatch({
    ...task, agent_runtime_type: agent.runtime_type,
    agent_config: JSON.stringify({ ...config, ...draft, ...(primary === undefined ? {} : { model: { primary } }) }),
  }, typeof task.target === 'string' && !!task.target)
  return NextResponse.json({ route }, { headers: { 'Cache-Control': 'no-store' } })
}
