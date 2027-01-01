import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { requireWorkspaceId } from '@/lib/enforcement/workspace-scope'
import { readReplay } from '@/lib/activity-replay'

export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const scope = requireWorkspaceId(auth.user)
  if ('response' in scope) return scope.response
  // Mission history and cross-actor evidence require a human session.
  const { user } = auth
  if (user.agent_name || user.agent_id || !('sessionId' in user) || !Number.isSafeInteger(user.sessionId)) {
    return NextResponse.json({ error: 'Sign in with a user session' }, { status: 403 })
  }

  const params = new URL(request.url).searchParams
  const ids = [...params.getAll('task'), ...params.getAll('mission')]
  const offset = params.get('offset') ?? '0'
  if (ids.length !== 1 || !/^[1-9]\d*$/.test(ids[0]) || !Number.isSafeInteger(Number(ids[0]))
    || params.getAll('offset').length > 1 || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
    return NextResponse.json({ error: 'Expected one task or mission ID and a valid offset' }, { status: 400 })
  }

  try {
    const db = getDatabase()
    // Never call task GET or scheduler helpers: they can reconcile pending work.
    const replay = db.transaction(() => readReplay(db, scope.workspaceId,
      params.has('task') ? 'task' : 'mission', Number(ids[0]), Number(offset)))()
    if (!replay) return NextResponse.json({ error: 'Replay not found' }, { status: 404 })
    return NextResponse.json(replay, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return NextResponse.json({ error: 'Replay unavailable' }, { status: 500 })
  }
}
