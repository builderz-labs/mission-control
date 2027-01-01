import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { denyConfinedAgent, requireWorkspaceId } from '@/lib/enforcement/workspace-scope'
import { mutationLimiter } from '@/lib/rate-limit'
import { knowledgeCommand, KnowledgeError, knowledgeQuery, projectKnowledge } from '@/lib/project-knowledge'

async function handle(request: NextRequest, write: boolean) {
  const auth = requireRole(request, write ? 'operator' : 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const denied = denyConfinedAgent(auth.user, 'access project knowledge')
  if (denied) return denied
  const scope = requireWorkspaceId(auth.user)
  if ('response' in scope) return scope.response
  if (write) {
    const limited = mutationLimiter(request)
    if (limited) return limited
  }
  try {
    const params = new URL(request.url).searchParams
    const input = write
      ? knowledgeCommand.safeParse(await request.json().catch(() => null))
      : knowledgeQuery.safeParse(Object.fromEntries(params))
    if (!input.success || (!write && params.size !== new Set(params.keys()).size)) {
      return NextResponse.json({ error: 'Check the project, entry and field lengths.' }, { status: 400 })
    }
    const result = projectKnowledge(getDatabase(), auth.user, input.data)
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    if (error instanceof KnowledgeError) return NextResponse.json({ error: error.message }, { status: error.status })
    return NextResponse.json({ error: 'Project knowledge unavailable. Refresh to check the latest version.' }, { status: 500 })
  }
}

export function GET(request: NextRequest) { return handle(request, false) }
export function POST(request: NextRequest) { return handle(request, true) }
