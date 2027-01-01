import type Database from 'better-sqlite3'
import { z } from 'zod'

// The host is a browser session in this local pilot. No remote execution channel.
export const coordinationMigration = {
  id: '067_cloud_coordination',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS coordination_policy (
        tenant INTEGER, workspace INTEGER, enabled INTEGER NOT NULL,
        changed INTEGER NOT NULL, actor INTEGER NOT NULL,
        PRIMARY KEY (tenant, workspace)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS coordination_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tenant INTEGER NOT NULL, workspace INTEGER NOT NULL,
        enabled INTEGER NOT NULL, changed INTEGER NOT NULL, actor INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS coordination_scope ON coordination_changes(tenant, workspace, id);
      CREATE TABLE IF NOT EXISTS coordination_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tenant INTEGER NOT NULL, workspace INTEGER NOT NULL,
        session INTEGER NOT NULL, owner INTEGER NOT NULL, requested INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
        approved INTEGER, approver INTEGER, revoked INTEGER, revoker INTEGER,
        contact INTEGER, disconnected INTEGER, cursor INTEGER NOT NULL DEFAULT 0,
        UNIQUE (tenant, workspace, owner)
      );
      CREATE TABLE IF NOT EXISTS coordination_events (
        device INTEGER REFERENCES coordination_devices(id), seq INTEGER,
        outcome TEXT NOT NULL, received INTEGER NOT NULL,
        PRIMARY KEY (device, seq)
      ) WITHOUT ROWID;
    `)
  },
}

const id = z.number().int().positive()
const receipt = z.strictObject({
  seq: id,
  outcome: z.enum(['succeeded', 'failed', 'cancelled']),
})
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('review') }),
  z.strictObject({ action: z.literal('policy'), enabled: z.boolean() }),
  z.strictObject({ action: z.literal('request') }),
  z.strictObject({ action: z.literal('approve'), device: id, generation: id }),
  z.strictObject({ action: z.literal('revoke'), device: id }),
  z.strictObject({ action: z.literal('disconnect'), device: id }),
  z.strictObject({
    action: z.literal('sync'), device: id, events: z.array(receipt).max(32),
    source: z.strictObject({ tenant: id, workspace: id }).optional(),
  }),
])

type Principal = { id: number; sessionId: number; tenant_id: number; workspace_id: number }
type Device = {
  id: number; owner: number; requested: number; generation: number; approved: number | null
  approver: number | null; revoked: number | null; revoker: number | null
  contact: number | null; disconnected: number | null; cursor: number; mine: number; active: number
}
type Policy = { enabled: number; changed: number; actor: number }

export class PilotError extends Error {}
export class PilotAccessDenied extends PilotError {}

export function coordinate(db: Database.Database, user: Principal, input: unknown, now = Date.now()) {
  const parsed = command.safeParse(input)
  if (!parsed.success) throw new PilotError('Invalid pilot request.')
  const op = parsed.data
  // The adapter asserts its local source scope. Only the session grants access.
  if (op.action === 'sync' && op.source &&
    (op.source.tenant !== user.tenant_id || op.source.workspace !== user.workspace_id)) {
    throw new PilotError('Receipt source does not match the signed-in workspace.')
  }
  const scope = [user.tenant_id, user.workspace_id]
  return db.transaction(() => {
    // Recheck the live membership and session under the same lock as the write.
    const actor = db.prepare(`
      SELECT u.role FROM users u JOIN user_sessions s ON s.user_id = u.id
      JOIN workspaces w ON w.id = u.workspace_id
      JOIN tenants t ON t.id = w.tenant_id AND t.status = 'active'
      WHERE w.tenant_id = ? AND w.id = ? AND s.tenant_id = w.tenant_id
        AND s.workspace_id = w.id AND u.id = ? AND s.id = ?
        AND u.is_approved = 1 AND s.expires_at > ?
    `).get(...scope, user.id, user.sessionId, Math.floor(now / 1000)) as { role: string } | undefined
    const admin = actor?.role === 'admin'
    if (!admin && actor?.role !== 'operator') throw new PilotAccessDenied('Access denied.')

    const policy = db.prepare('SELECT enabled, changed, actor FROM coordination_policy WHERE tenant=? AND workspace=?')
      .get(...scope) as Policy | undefined
    const enabled = policy?.enabled === 1
    if (op.action === 'review') {
      const devices = db.prepare(`
        SELECT id, owner, requested, generation, approved, approver, revoked, revoker,
          contact, disconnected, cursor, session = ? AS mine,
          EXISTS (SELECT 1 FROM user_sessions s WHERE s.id = d.session AND s.user_id = d.owner
            AND s.workspace_id = d.workspace AND s.tenant_id = d.tenant AND s.expires_at > ?) AS active
        FROM coordination_devices d WHERE tenant=? AND workspace=? AND (? OR session=?) ORDER BY id
      `).all(user.sessionId, Math.floor(now / 1000), ...scope, Number(admin), user.sessionId) as Device[]
      return {
        version: 1, tenant: user.tenant_id, workspace: user.workspace_id, asOf: now,
        admin, enabled, policy: policy ?? null,
        changes: admin ? db.prepare(`SELECT enabled, changed, actor FROM coordination_changes
          WHERE tenant=? AND workspace=? ORDER BY id DESC LIMIT 100`).all(...scope) : [],
        devices: devices.map(d => {
          const age = d.contact === null ? Infinity : now - d.contact
          const state = d.revoked !== null ? 'Revoked' : !d.active ? 'Expired' : !enabled ? 'Suspended'
            : d.approved === null ? 'Pending' : d.disconnected !== null || age >= 300_000 ? 'Offline'
            : age >= 60_000 ? 'Stale' : 'Online'
          const events = db.prepare('SELECT seq, outcome, received FROM coordination_events WHERE device=? ORDER BY seq')
            .all(d.id) as (z.infer<typeof receipt> & { received: number })[]
          return { ...d, state, events }
        }),
      }
    }

    if (op.action === 'policy') {
      if (!admin) throw new PilotError('Admin access required.')
      if (enabled === op.enabled) return
      db.prepare('INSERT INTO coordination_changes (tenant,workspace,enabled,changed,actor) VALUES (?,?,?,?,?)')
        .run(...scope, Number(op.enabled), now, user.id)
      db.prepare(`INSERT INTO coordination_policy (tenant,workspace,enabled,changed,actor) VALUES (?,?,?,?,?)
        ON CONFLICT(tenant,workspace) DO UPDATE SET enabled=excluded.enabled,changed=excluded.changed,actor=excluded.actor`)
        .run(...scope, Number(op.enabled), now, user.id)
      return
    }
    if (!enabled && op.action !== 'revoke') throw new PilotError('Coordination suspended.')
    if (op.action === 'request') {
      // One dedicated account per host. A replacement session needs new approval.
      const prior = db.prepare(`SELECT id, session, revoked FROM coordination_devices
        WHERE tenant=? AND workspace=? AND owner=?`).get(...scope, user.id) as
        { id: number; session: number; revoked: number | null } | undefined
      if (prior) {
        if (prior.revoked !== null) throw new PilotError('Device revoked.')
        if (prior.session === user.sessionId) return { device: prior.id }
        if (db.prepare('SELECT 1 FROM user_sessions WHERE id=? AND expires_at>?')
          .get(prior.session, Math.floor(now / 1000))) throw new PilotError('Device already paired.')
        db.prepare(`UPDATE coordination_devices SET session=?, requested=?, generation=generation+1, approved=NULL,
          approver=NULL, disconnected=? WHERE id=?`).run(user.sessionId, now, now, prior.id)
        return { device: prior.id }
      }
      const count = db.prepare('SELECT count(*) FROM coordination_devices WHERE tenant=? AND workspace=?')
        .pluck().get(...scope) as number
      if (count >= 16) throw new PilotError('Workspace pilot limit reached.')
      const row = db.prepare(`INSERT INTO coordination_devices (tenant,workspace,session,owner,requested)
        VALUES (?,?,?,?,?)`).run(...scope, user.sessionId, user.id, now)
      return { device: Number(row.lastInsertRowid) }
    }
    const device = db.prepare(`SELECT id, generation, approved, revoked, cursor, session = ? AS mine
      FROM coordination_devices WHERE tenant=? AND workspace=? AND id=?`)
      .get(user.sessionId, ...scope, op.device) as Device | undefined
    if (!device || device.revoked !== null) throw new PilotError('Device unavailable.')
    if (op.action === 'approve' || op.action === 'revoke') {
      if (!admin) throw new PilotError('Admin access required.')
      if (op.action === 'approve') {
        if (op.generation !== device.generation) throw new PilotError('Refresh the pending request.')
        db.prepare('UPDATE coordination_devices SET approved=?, approver=? WHERE id=? AND approved IS NULL')
          .run(now, user.id, device.id)
      } else {
        db.prepare('UPDATE coordination_devices SET revoked=?, revoker=? WHERE id=?').run(now, user.id, device.id)
      }
      return
    }
    if (!device.mine || device.approved === null) throw new PilotError('Device unavailable.')
    if (op.action === 'disconnect') {
      db.prepare('UPDATE coordination_devices SET disconnected=? WHERE id=?').run(now, device.id)
      return
    }

    let cursor = device.cursor
    for (const event of op.events) {
      if (event.seq <= cursor) {
        const prior = db.prepare('SELECT outcome FROM coordination_events WHERE device=? AND seq=?')
          .get(device.id, event.seq) as { outcome: string } | undefined
        if (prior?.outcome !== event.outcome) throw new PilotError('Conflicting receipt. Review the saved sequence.')
        continue
      }
      if (event.seq !== cursor + 1) throw new PilotError('Missing receipt. Resume from the saved cursor.')
      if (cursor >= 1000) throw new PilotError('Pilot limit reached. Export the review.')
      db.prepare('INSERT INTO coordination_events (device,seq,outcome,received) VALUES (?,?,?,?)')
        .run(device.id, event.seq, event.outcome, now)
      cursor = event.seq
    }
    db.prepare('UPDATE coordination_devices SET cursor=?, contact=?, disconnected=NULL WHERE id=?')
      .run(cursor, now, device.id)
    return { cursor }
  }).immediate()
}
