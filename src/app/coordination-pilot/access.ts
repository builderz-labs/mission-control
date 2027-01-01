import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { sessionRevision } from '@/lib/session-revision'
import { browserSession } from '@/lib/browser-session'
import { getDatabase } from '@/lib/db'
import { coordinate, PilotError } from '@/lib/cloud-coordination/pilot'

export async function pilot(input: unknown, expected?: string) {
  if (process.env.MC_COORDINATION_PILOT !== '1') notFound()
  const user = browserSession(await headers())
  if (!user || !user.is_approved || !['admin', 'operator'].includes(user.role)) notFound()
  const scope = [user.tenant_id, user.workspace_id, user.id].join('/')
  if (expected !== undefined && expected !== scope) throw new PilotError('Workspace changed.')
  const db = getDatabase()
  return { scope, revision: sessionRevision(user), result: coordinate(db, user, input) }
}

export async function snapshot() {
  const { scope, result, revision } = await pilot({ action: 'review' })
  if (!result || !result.devices) notFound()
  return { scope, review: result, revision }
}
