import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { hostConfig } from './host-config'

type DB = Database.Database
export const localProviderReceipts = {
  id: '068_local_provider_receipts',
  up(db: DB) {
    db.exec(`
      CREATE TABLE local_provider_receipts (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        tenant_id INTEGER NOT NULL,
        workspace_id INTEGER NOT NULL,
        -- Deleting a task revokes its viewer grants, but cannot undo a send.
        task_id INTEGER NOT NULL,
        agent_id INTEGER NOT NULL,
        claim TEXT NOT NULL,
        decision TEXT NOT NULL,
        adapter TEXT NOT NULL CHECK(adapter IN ('claude','codex','openclaw','local')),
        state TEXT NOT NULL CHECK(state IN ('unconfirmed','accepted','succeeded','failed','cancelled')),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(tenant_id,workspace_id,claim),
        UNIQUE(tenant_id,workspace_id,decision)
      );
      CREATE UNIQUE INDEX local_provider_unresolved ON local_provider_receipts(task_id)
        WHERE state IN ('unconfirmed','accepted');
    `)
  },
}

type Scope = { tenant: number; workspace: number; task: number }
export type HostAttempt = Scope & {
  agent: number
  claim: string
  decision: string
  adapter: 'claude' | 'codex' | 'openclaw' | 'local'
}
type Outcome = 'accepted' | 'succeeded' | 'failed' | 'cancelled'
type Ticket = Scope & { id: string; claim: string }
type Status = { state: Outcome | 'unconfirmed'; updated_at: number }

function owner(workspace: number) {
  const config = hostConfig()
  if (process.env.MC_LOCAL_PROVIDER_RECEIPTS !== '1' || config?.workspace !== workspace) return null
  return JSON.stringify([config.origin, config.host, config.account])
}

// Trusted scheduler boundary only. The caller must independently verify a
// durable decision and exact route under this write lock, immediately before
// its existing send. No HTTP, browser, sync or wake event can invoke it.
export function reserveHostAttempt(db: DB, attempt: Readonly<HostAttempt>,
  authorizedAndReady: (input: Readonly<HostAttempt>) => boolean): Ticket | null {
  const host = owner(attempt.workspace)
  if (!host || db.inTransaction || !attempt.claim.trim() || !attempt.decision.trim() ||
      !['claude','codex','openclaw','local'].includes(attempt.adapter)) return null
  const input = Object.freeze({ ...attempt })
  return db.transaction(() => {
    if (db.prepare(`SELECT count(*) FROM sqlite_master WHERE type='table'
      AND name IN ('missions','mission_tasks','local_provider_receipts')`).pluck().get() !== 3) return null
    if (authorizedAndReady(input) !== true) return null
    const id = randomUUID()
    const result = db.prepare(`
      INSERT INTO local_provider_receipts
        (id, host, tenant_id, workspace_id, task_id, agent_id, claim, decision, adapter, state)
      SELECT @id, @host, @tenant, @workspace, t.id, a.id, @claim, @decision, @adapter, 'unconfirmed'
      FROM tasks t
      JOIN workspaces w ON w.id=t.workspace_id AND w.tenant_id=@tenant AND w.isolation='shared'
      JOIN tenants n ON n.id=w.tenant_id AND n.status='active'
      JOIN agents a ON a.id=@agent AND a.name=t.assigned_to AND a.workspace_id=w.id
      WHERE t.id=@task AND t.workspace_id=@workspace AND t.status='in_progress'
        AND a.hidden=0 AND a.status NOT IN ('paused','disabled')
        AND CASE WHEN json_valid(t.metadata) THEN json_extract(t.metadata, '$.dispatch_claim') END=@claim
        AND json_extract(t.metadata, '$.async_state') IS NULL
        AND NOT EXISTS (SELECT 1 FROM settings WHERE key='general.task_dispatch' AND value!='true')
        AND (t.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p
          WHERE p.id=t.project_id AND p.workspace_id=w.id AND p.status='active'))
        AND NOT EXISTS (
          SELECT 1 FROM mission_tasks mt LEFT JOIN missions m
            ON m.id=mt.mission_id AND m.workspace_id=mt.workspace_id
          WHERE mt.task_id=t.id AND (mt.workspace_id!=w.id OR mt.superseded_at IS NOT NULL
            OR m.status IS NOT 'active')
        )
      ON CONFLICT DO NOTHING
    `).run({ ...input, id, host })
    if (!result.changes) return null
    const { tenant, workspace, task, claim } = input
    return { tenant, workspace, task, claim, id }
  }).immediate()
}

// Recovery reads are intentionally distinct from the single-use reservation.
// The trusted adapter must match its original evidence, never resend a job.
export function reconcileHostReceipt(db: DB, attempt: HostAttempt, state: Outcome) {
  const host = owner(attempt.workspace)
  if (!host) return false
  const id = db.prepare(`
    SELECT id FROM local_provider_receipts WHERE host=@host AND tenant_id=@tenant
      AND workspace_id=@workspace AND task_id=@task AND agent_id=@agent
      AND claim=@claim AND decision=@decision AND adapter=@adapter
  `).pluck().get({ ...attempt, host })
  return typeof id === 'string' && recordHostReceipt(db, { ...attempt, id }, state)
}

// Only host-side evidence correlated to the original ticket can advance it.
// A lost response leaves the reservation intact. No timestamp releases it.
export function recordHostReceipt(db: DB, ticket: Ticket, state: Outcome) {
  const host = owner(ticket.workspace)
  if (!host || !['accepted','succeeded','failed','cancelled'].includes(state)) return false
  return db.prepare(`
    UPDATE local_provider_receipts SET state=@state, updated_at=unixepoch()
    WHERE id=@id AND host=@host AND tenant_id=@tenant AND workspace_id=@workspace
      AND task_id=@task AND claim=@claim AND state IN ('unconfirmed','accepted') AND state!=@state
  `).run({ ...ticket, host, state }).changes === 1
}

// Called inside the grant transaction. Do not expose claim, ticket, decision,
// host account, adapter payload or gateway run identifiers to paired clients.
export function pairedReceipt(db: DB, host: string, scope: Scope): Status | null {
  if (owner(scope.workspace) !== host ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_provider_receipts'").get()) return null
  return db.prepare(`
    SELECT r.state, r.updated_at FROM local_provider_receipts r
    JOIN tasks t ON t.id=r.task_id AND t.workspace_id=r.workspace_id
    WHERE r.host=@host AND r.tenant_id=@tenant AND r.workspace_id=@workspace AND r.task_id=@task
      AND r.claim=CASE WHEN json_valid(t.metadata) THEN json_extract(t.metadata,'$.dispatch_claim') END
  `).get({ ...scope, host }) as Status | undefined ?? null
}
