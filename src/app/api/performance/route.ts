import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { denyConfinedAgent, requireWorkspaceId } from '@/lib/enforcement/workspace-scope'
import { readPerformance } from '@/lib/performance-analytics'
import { readLimiter } from '@/lib/rate-limit'

export function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const denied = denyConfinedAgent(auth.user, 'compare workspace performance') ?? readLimiter(request)
  if (denied) return denied
  const scope = requireWorkspaceId(auth.user)
  if ('response' in scope) return scope.response
  const days = new URL(request.url).searchParams.get('days') ?? '7'
  if (!['1', '7', '30'].includes(days)) {
    return NextResponse.json({ error: 'Choose 1, 7 or 30 days.' }, { status: 400 })
  }
  try {
    const report = readPerformance(getDatabase(), scope.workspaceId, Number(days), Math.floor(Date.now() / 1000))
    return NextResponse.json(report, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return NextResponse.json({ error: 'Performance data unavailable.' }, { status: 500 })
  }
}
