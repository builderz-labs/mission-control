import type { Database } from 'better-sqlite3'
import { z } from 'zod'
import { capabilities, extensionId, releases, type Capability, type ExtensionId } from './catalog'

type Scope = { workspaceId: number; actorId: number }
type Pin = {
  publisher: string
  digest: string
  previous_digest: string | null
  grant_name: string | null
  enabled: number
  revision: number
}

export const changeSchema = z.object({
  id: extensionId,
  workspaceId: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  action: z.enum(['pin', 'enable', 'disable', 'revoke', 'rollback']),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  publisher: z.literal('mission-control'),
  grant: z.string().max(64).optional(),
}).strict()
export type Change = z.infer<typeof changeSchema>

function inspect(db: Database, workspace: number, id: ExtensionId) {
  const row = db.prepare('SELECT * FROM extension_pins WHERE workspace_id = ? AND extension_id = ?')
    .get(workspace, id) as Pin | undefined
  const versions = releases(id)
  const current = versions.find(v => v.id === id && v.digest === row?.digest && v.publisher === row.publisher)
  const previous = versions.find(v => v.id === id && v.digest === row?.previous_digest && v.publisher === row.publisher)
  const granted = !!current && row?.grant_name === current.capability
  return {
    id, latest: versions[0], alternatives: row ? [] : versions.slice(1), current, previous, revision: row?.revision ?? 0,
    enabled: granted && row?.enabled === 1, granted,
    pinnedDigest: row?.digest, publisher: row?.publisher,
  }
}

// Read-only page revalidation. Never issue grants, expose audit history or
// substitute this display check for authorizeExtension at point of use.
export function pageGrantActive(db: Database, user: { id: number; workspace_id: number; tenant_id: number }, id: ExtensionId) {
  return db.transaction(() => {
    const member = db.prepare(`SELECT 1 FROM users u JOIN workspaces w ON w.id=u.workspace_id
      WHERE u.id=? AND w.id=? AND w.tenant_id=? AND u.is_approved=1 AND u.role='admin'`)
      .get(user.id, user.workspace_id, user.tenant_id)
    if (!member || (id === 'payments' && process.env.MC_PAYMENTS_PREVIEW !== '1')) return false
    return inspect(db, user.workspace_id, id).enabled
  })()
}

type Event = { id: number; actor_id: number; extension_id: string; action: string; created_at: number; digest: string | null; capability: string | null }

export function listExtensions(db: Database, workspaceId: number) {
  return {
    workspaceId,
    items: extensionId.options.map(id => inspect(db, workspaceId, id)),
    events: db.prepare(`SELECT id, actor_id, extension_id, action, created_at, digest, capability
      FROM extension_audit WHERE workspace_id = ? ORDER BY id DESC LIMIT 50`).all(workspaceId) as Event[],
  }
}

function audit(db: Database, scope: Scope, id: ExtensionId, action: string, digest?: string, capability?: string) {
  db.prepare(`INSERT INTO extension_audit(workspace_id,actor_id,extension_id,action,digest,capability)
    VALUES (?,?,?,?,?,?)`).run(scope.workspaceId, scope.actorId, id, action, digest ?? null, capability ?? null)
}

// A stale browser tab must never re-enable a revoked grant or act on a switched workspace.
export function changeExtension(db: Database, scope: Scope, change: Change) {
  return db.transaction(() => {
    const { id, action, digest, publisher, revision, grant } = change
    if (scope.workspaceId !== change.workspaceId) return false
    const state = inspect(db, scope.workspaceId, id)
    if (state.revision !== revision || (state.publisher && state.publisher !== publisher)) return false
    const update = action === 'pin' || action === 'rollback'
    const target = action === 'pin'
      ? [state.latest, ...state.alternatives].find(version => version.digest === digest)
      : action === 'rollback' ? state.previous : state.current
    if (digest !== (update ? target?.digest : state.pinnedDigest)) return false
    if (update && (digest === state.pinnedDigest || target?.publisher !== publisher)) return false
    if (action === 'enable') {
      if (!target || target.capability !== grant || state.enabled) return false
    } else if (grant !== undefined) return false
    if (action === 'disable' && !state.enabled) return false
    if (update) {
      db.prepare(`INSERT INTO extension_pins(workspace_id,extension_id,publisher,digest,previous_digest,enabled,revision)
        VALUES (?,?,?,?,?,0,1) ON CONFLICT(workspace_id,extension_id) DO UPDATE SET
        previous_digest=excluded.previous_digest, digest=excluded.digest, grant_name=NULL,
        enabled=0, revision=revision+1`).run(scope.workspaceId, id, publisher, digest,
          action === 'pin' ? state.current?.digest ?? null : null)
    } else {
      db.prepare(`UPDATE extension_pins SET enabled=?, grant_name=?, revision=revision+1
        WHERE workspace_id=? AND extension_id=?`).run(action === 'enable' ? 1 : 0,
          action === 'disable' && target?.adapter.onDisable === 'retain' ? target.capability : grant ?? null, scope.workspaceId, id)
    }
    audit(db, scope, id, action, digest, grant ?? target?.capability)
    return true
  }).immediate()
}

// Trusted server adapters supply authenticated IDs and a constant operation.
// Call at the point of use after adapter policy checks. Never cache this decision.
export function authorizeExtension(db: Database, scope: Scope, capability: Capability): boolean {
  const id = extensionId.options.find(key => capabilities[key] === capability)
  if (!id || !Number.isSafeInteger(scope.actorId) || !Number.isSafeInteger(scope.workspaceId)
    || scope.actorId <= 0 || scope.workspaceId <= 0) return false
  return db.transaction(() => {
    const actor = db.prepare("SELECT role FROM users WHERE workspace_id=? AND id=? AND role='admin' AND is_approved=1")
      .get(scope.workspaceId, scope.actorId) as { role: string } | undefined
    if (!actor) return false
    const state = inspect(db, scope.workspaceId, id)
    const allowed = state.enabled && state.current?.capability === capability && state.current.adapter.role === actor.role
    audit(db, scope, id, allowed ? 'allow' : 'deny', state.pinnedDigest, capability)
    return allowed
  }).immediate()
}
