import { trustedProxyUsername, validateSession } from './auth'
import { getDatabase } from './db'
import { parseMcSessionCookieHeader } from './session-cookie'

// Cookie-only pages still require a live human session. A trusted proxy can
// constrain that session, never replace it or provision a user on a page read.
export function browserSession(headers: Pick<Headers, 'get'>) {
  const token = parseMcSessionCookieHeader(headers.get('cookie') ?? '')
  return token ? boundSession(headers, token) : null
}

// Host-only routes must keep their stricter cookie selection.
export function boundSession(headers: Pick<Headers, 'get'>, token: string) {
  const session = validateSession(token)
  if (!session) return null
  const proxy = trustedProxyUsername(headers)
  if (!proxy) return session
  if (session.username !== proxy) return null
  const matches = getDatabase().prepare(`SELECT 1 FROM users u JOIN workspaces w ON w.id=u.workspace_id
    WHERE u.id=? AND u.username=? AND u.role=? AND u.is_approved=1 AND w.id=? AND w.tenant_id=?`)
    .get(session.id, proxy, session.role, session.workspace_id, session.tenant_id)
  return matches ? session : null
}
