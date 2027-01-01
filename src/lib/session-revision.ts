import { createHash } from 'node:crypto'
import type { User } from './auth'

// Equality marker for rendered UI only. Never include a cookie or use it for authorization.
export function sessionRevision(user: User) {
  return createHash('sha256').update(JSON.stringify([
    user.id, user.tenant_id, user.workspace_id, user.role, user.is_approved,
    'sessionId' in user ? user.sessionId : null,
  ])).digest('hex')
}
