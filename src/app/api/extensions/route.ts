import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { changeExtension, changeSchema, listExtensions, type Change } from '@/lib/extensions'

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

async function handle(request: Request, write: boolean) {
  const auth = requireRole(request, 'admin')
  if (!auth.user) return json({ error: auth.error }, auth.status)
  const user = auth.user
  if (!('sessionId' in user) || !user.is_approved || user.id <= 0) {
    return json({ error: 'Sign in as a workspace administrator.' }, 403)
  }
  let change: Change | undefined
  if (write) {
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json'
      || request.headers.get('sec-fetch-site') !== 'same-origin') {
      return json({ error: 'Use the Extensions page to change access.' }, 403)
    }
    const result = changeSchema.safeParse(await request.json().catch(() => null))
    if (!result.success) return json({ error: 'Invalid extension request.' }, 400)
    change = result.data
  }
  const db = getDatabase()
  const scope = { actorId: user.id, workspaceId: user.workspace_id }
  return db.transaction(() => {
    const member = db.prepare(`SELECT 1 FROM users u JOIN workspaces w ON w.id=u.workspace_id
      WHERE u.id=? AND w.id=? AND w.tenant_id=? AND u.is_approved=1 AND u.role='admin'`)
      .get(user.id, user.workspace_id, user.tenant_id)
    if (!member) return json({ error: 'Workspace access denied.' }, 403)
    if (change && !changeExtension(db, scope, change)) {
      return json({ error: 'Extension settings changed. Reload and review the permission.' }, 409)
    }
    return json({
      ...listExtensions(db, scope.workspaceId),
      paymentsPreview: process.env.MC_PAYMENTS_PREVIEW === '1',
    })
  }).immediate()
}

export function GET(request: Request) {
  return handle(request, false)
}

export function POST(request: Request) {
  return handle(request, true)
}
