import type Database from 'better-sqlite3'
import { z } from 'zod'

// Customer-side only. Give each enrolled stream its own local database.
// Retain overlap until the customer retires the pilot, including acknowledged rows.
export function customerOutbox(db: Database.Database, identity: {
  tenant: number; workspace: number; device: number; host: string
}) {
  const { tenant, workspace, device, host } = identity
  for (const id of [tenant, workspace, device]) z.number().int().positive().parse(id)
  z.string().min(1).max(2048).parse(host)
  db.exec(`CREATE TABLE IF NOT EXISTS stream (
      id INTEGER PRIMARY KEY CHECK(id=1), tenant INTEGER, workspace INTEGER, device INTEGER, host TEXT
    );
    CREATE TABLE IF NOT EXISTS receipts (seq INTEGER PRIMARY KEY, receipt TEXT UNIQUE NOT NULL, outcome TEXT NOT NULL);`)
  db.prepare('INSERT OR IGNORE INTO stream VALUES (1,?,?,?,?)').run(tenant, workspace, device, host)
  if (!db.prepare('SELECT 1 FROM stream WHERE tenant=? AND workspace=? AND device=? AND host=?')
    .get(tenant, workspace, device, host)) throw Error('Wrong customer stream.')
  return {
    append(receipt: string, outcome: 'succeeded' | 'failed' | 'cancelled') {
      z.string().min(1).max(128).parse(receipt)
      z.enum(['succeeded', 'failed', 'cancelled']).parse(outcome)
      return db.transaction(() => {
        const prior = db.prepare('SELECT seq, outcome FROM receipts WHERE receipt=?').get(receipt) as
          { seq: number; outcome: string } | undefined
        if (prior) {
          if (prior.outcome !== outcome) throw Error('Conflicting customer receipt.')
          return prior.seq
        }
        const seq = Number(db.prepare('SELECT count(*) FROM receipts').pluck().get()) + 1
        if (seq > 1000) throw Error('Export and retire this pilot stream.')
        db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(seq, receipt, outcome)
        return seq
      }).immediate()
    },
    batch(cursor: number) {
      z.number().int().nonnegative().parse(cursor)
      const tail = Number(db.prepare('SELECT count(*) FROM receipts').pluck().get())
      if (cursor > tail) throw Error('Customer evidence missing.')
      const events = db.prepare('SELECT seq, outcome FROM receipts WHERE seq>=? ORDER BY seq LIMIT 32')
        .all(Math.max(1, cursor))
      return { action: 'sync', device, events }
    },
  }
}

// An explicit customer call only. The caller supplies its authenticated same-origin
// transport and trusted host configuration. No scheduler or provider writes.
export async function syncProviderReceipts(
  source: Database.Database, local: Database.Database,
  identity: Parameters<typeof customerOutbox>[1], sessionFetch: typeof fetch,
) {
  const { tenant, workspace, device, host } = identity
  if (process.env.MC_COORDINATION_PILOT !== '1' || process.env.MC_LOCAL_PROVIDER_RECEIPTS !== '1') {
    throw Error('Customer receipt sync disabled.')
  }
  const queue = customerOutbox(local, identity)
  async function send(command: ReturnType<typeof queue.batch>) {
    const response = await sessionFetch('/coordination-pilot/host', {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-MC-Pilot': '1' },
      body: JSON.stringify({ ...command, source: { tenant, workspace } }), signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw Error('Check the host grant and cursor.')
    return z.strictObject({ cursor: z.number().int().min(0).max(1000) }).parse(await response.json()).cursor
  }
  let cursor = await send({ action: 'sync', device, events: [] })
  const rows = source.prepare(`SELECT id, state FROM local_provider_receipts
    WHERE tenant_id=? AND workspace_id=? AND host=? AND state IN ('succeeded','failed','cancelled')
    ORDER BY updated_at, id LIMIT 1001`).all(tenant, workspace, host) as
    { id: string; state: Parameters<typeof queue.append>[1] }[]
  if (rows.length > 1000) throw Error('Customer pilot limit reached.')
  for (const row of rows) queue.append(row.id, row.state)

  for (;;) {
    const batch = queue.batch(cursor)
    if (!batch.events.length) return cursor
    const next = await send(batch)
    if (next !== (batch.events.at(-1) as { seq: number }).seq) throw Error('Unexpected receipt cursor.')
    if (next === cursor) return cursor
    cursor = next
  }
}
