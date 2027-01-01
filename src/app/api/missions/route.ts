import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { requireWorkspaceId } from '@/lib/enforcement/workspace-scope'
import { mutationLimiter } from '@/lib/rate-limit'
import { validateBody } from '@/lib/validation'
import { commandSchema } from '@/lib/missions/plan'
import { MissionConflict, readMissions, resources, writeMission } from '@/lib/missions/store'

function access(request: Request, role: 'viewer' | 'operator') {
  const auth = requireRole(request, role)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const { user } = auth
  const scope = requireWorkspaceId(user)
  if ('response' in scope) return scope.response
  if (user.agent_name || user.agent_id || !('sessionId' in user) || !Number.isSafeInteger(user.sessionId)) {
    return NextResponse.json({ error: 'Sign in with a user session.' }, { status: 403 })
  }
  return { workspace: scope.workspaceId, user }
}

export function GET(request: NextRequest) {
  const auth = access(request, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { workspace, user } = auth
  const query = request.nextUrl.searchParams.get('id')
  const id = query === null ? undefined : Number(query)
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) {
    return NextResponse.json({ error: 'Invalid mission ID.' }, { status: 400 })
  }
  const db = getDatabase()
  const decisions = request.nextUrl.searchParams.get('decisions') === '1'
  const data = db.transaction(() => decisions ? {
    workspace_id: workspace, canEdit: user.role !== 'viewer',
    missions: readMissions(db, workspace).map(({ id, status, goal, updated_at }) => ({ id, status, goal, updated_at })),
  } : ({
    workspace_id: workspace, canEdit: user.role !== 'viewer',
    missions: readMissions(db, workspace, id), ...resources(db, workspace),
  }))()
  return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } })
}

const body = z.object({ workspace_id: z.number().int().positive(), command: commandSchema }).strict()
export async function POST(request: NextRequest) {
  const auth = access(request, 'operator')
  if (auth instanceof NextResponse) return auth
  const limited = mutationLimiter(request)
  if (limited) return limited
  const result = await validateBody(request, body)
  if ('error' in result) return result.error
  if (result.data.workspace_id !== auth.workspace) {
    return NextResponse.json({ error: 'Workspace changed. Reload the page.' }, { status: 409 })
  }
  try {
    const mission = writeMission(getDatabase(), auth.workspace, auth.user.username, result.data.command)
    return NextResponse.json({ mission })
  } catch (error) {
    if (error instanceof MissionConflict) return NextResponse.json({ error: error.message }, { status: 409 })
    return NextResponse.json({ error: 'Could not save this mission. Refresh to check its status.' }, { status: 500 })
  }
}
