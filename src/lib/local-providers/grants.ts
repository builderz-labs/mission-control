import { randomBytes, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { User } from '../auth'
import { pairedReceipt } from './receipts'

export const localProviderGrants = {
  id: '059_local_provider_grants',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE local_provider_grants (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        tenant_id INTEGER NOT NULL,
        workspace_id INTEGER NOT NULL,
        session_id INTEGER NOT NULL REFERENCES user_sessions(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        challenge TEXT UNIQUE,
        expires INTEGER NOT NULL,
        UNIQUE(host, tenant_id, workspace_id, session_id)
      );
    `)
  },
}

type Principal = Pick<User, 'id' | 'role' | 'workspace_id' | 'tenant_id'> & { sessionId: number }
type Grant = { id: string; task: number; expires: number; username: string; mine: number; pending: number; canConfirm: number }
type Action = { action: 'request'; task: number } | { action: 'confirm'; id: string; code: string }
  | { action: 'revoke'; id: string } | { action: 'read' }

// A challenge is never a login credential. Only another signed-in admin session
// can confirm it. A single browser can watch one task at a time.
export function grants(db: Database.Database, host: string, user: Principal, input: Action, now = Date.now()) {
  const params = {
    host, tenant: user.tenant_id, workspace: user.workspace_id, me: user.sessionId,
    uid: user.id, now, admin: Number(user.role === 'admin'),
  }
  const scope = 'host = @host AND tenant_id = @tenant AND workspace_id = @workspace'
  const own = 'session_id = @me AND user_id = @uid'
  return db.transaction(() => {
    if (input.action === 'request') {
      db.prepare('DELETE FROM local_provider_grants WHERE expires <= ?').run(now)
      const result = db.prepare(`
        INSERT OR IGNORE INTO local_provider_grants
        (id, host, tenant_id, workspace_id, session_id, user_id, task_id, challenge, expires)
        SELECT @id, @host, @tenant, @workspace, @me, @uid, id, @code, @until
        FROM tasks WHERE id = @task AND workspace_id = @workspace
      `).run({ ...params, task: input.task, id: randomUUID(), code: randomBytes(8).toString('hex'), until: now + 300_000 })
      if (!result.changes) return null
    }
    if (input.action === 'confirm') {
      if (!params.admin || !db.prepare(`
        UPDATE local_provider_grants SET challenge = NULL, expires = @until
        WHERE ${scope} AND session_id != @me AND user_id != @uid AND id = @id AND challenge = @code AND expires > @now
          AND EXISTS (SELECT 1 FROM user_sessions s WHERE s.id = local_provider_grants.session_id
            AND s.user_id = local_provider_grants.user_id AND s.expires_at > @now / 1000
            AND s.workspace_id = @workspace AND s.tenant_id = @tenant)
      `).run({ ...params, id: input.id, code: input.code, until: now + 3_600_000 }).changes) return null
    }
    if (input.action === 'revoke') {
      if (!db.prepare(`DELETE FROM local_provider_grants WHERE ${scope}
        AND id = @id AND (@admin OR (${own}))`).run({ ...params, id: input.id }).changes) return null
    }
    const devices = db.prepare(`
      SELECT id, task_id AS task, expires, (${own}) AS mine, challenge IS NOT NULL AS pending,
        (@admin AND session_id != @me AND user_id != @uid) AS canConfirm,
        (SELECT username FROM users WHERE id = user_id) AS username
      FROM local_provider_grants WHERE ${scope} AND expires > @now AND (@admin OR (${own}))
      ORDER BY expires DESC
    `).all(params) as Grant[]
    const mine = devices.find(d => d.mine)
    const code = mine?.pending ? db.prepare('SELECT challenge FROM local_provider_grants WHERE id = ?')
      .pluck().get(mine.id) as string : null
    const snapshot = mine && !mine.pending ? db.prepare(`
      SELECT id, status, updated_at FROM tasks WHERE id = ? AND workspace_id = ?
    `).get(mine.task, user.workspace_id) as { id: number; status: string; updated_at: number } | undefined : null
    const receipt = snapshot ? pairedReceipt(db, host, {
      tenant: user.tenant_id, workspace: user.workspace_id, task: snapshot.id,
    }) : null
    return { devices, code, snapshot: snapshot ?? null, receipt, checkedAt: now }
  })()
}
