// @vitest-environment node
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runMigrations } from '../migrations'
import { localProviderReceipts, recordHostReceipt, reconcileHostReceipt, reserveHostAttempt } from './receipts'

let db: Database.Database
let dir: string
const attempt = { tenant: 1, workspace: 1, task: 41, agent: 9, decision: 'approval-1', claim: 'claim-1', adapter: 'codex' } as const
const ready = () => true
function reopen() {
  db = new Database(join(dir, 'fixture.db'))
  db.pragma('foreign_keys = ON')
}

beforeEach(() => {
  vi.stubEnv('MC_LOCAL_PROVIDER_ORIGIN', 'https://fixture.invalid')
  vi.stubEnv('MC_LOCAL_PROVIDER_HOST', 'synthetic')
  vi.stubEnv('MC_LOCAL_PROVIDER_ACCOUNT', 'fixture')
  vi.stubEnv('MC_LOCAL_PROVIDER_WORKSPACE', '1')
  vi.stubEnv('MC_LOCAL_PROVIDER_RECEIPTS', '1')
  dir = mkdtempSync(join(tmpdir(), 'mc-host-receipts-'))
  reopen()
  runMigrations(db)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_provider_receipts'").get()) localProviderReceipts.up(db)
  // Minimal 061 projection for this branch. Combined verification uses the owner's migration.
  db.exec(`
    CREATE TABLE IF NOT EXISTS missions(id INTEGER PRIMARY KEY, workspace_id INTEGER, status TEXT);
    CREATE TABLE IF NOT EXISTS mission_tasks(workspace_id INTEGER, mission_id INTEGER, task_id INTEGER, superseded_at INTEGER);
    INSERT INTO agents(id,name,role,workspace_id,runtime_type) VALUES(9,'fixture','worker',1,'codex');
    INSERT INTO tasks(id,title,workspace_id,status,assigned_to,metadata)
      VALUES(41,'fixture',1,'in_progress','fixture','{"dispatch_claim":"claim-1"}');
  `)
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true })
  vi.unstubAllEnvs()
})

it('counts one separate synthetic effect across lost response, restart, duplicate wake and stale events', () => {
  const effects: string[] = []
  function tick() {
    const ticket = reserveHostAttempt(db, attempt, ready)
    if (ticket) effects.push(ticket.id)
  }
  tick()
  expect(effects).toHaveLength(1)
  db.close()
  reopen()
  db.exec("UPDATE local_provider_receipts SET updated_at=unixepoch()-660")
  tick()
  tick()
  expect(effects).toHaveLength(1)
  expect(db.prepare('SELECT state FROM local_provider_receipts').pluck().all()).toEqual(['unconfirmed'])
  expect(reconcileHostReceipt(db, { ...attempt, claim: 'old' }, 'succeeded')).toBe(false)
  expect(reconcileHostReceipt(db, attempt, 'accepted')).toBe(true)
  expect(reconcileHostReceipt(db, attempt, 'succeeded')).toBe(true)
  expect(reconcileHostReceipt(db, attempt, 'failed')).toBe(false)
  tick()
  expect(effects).toHaveLength(1)
  expect(db.prepare('SELECT state FROM local_provider_receipts').pluck().all()).toEqual(['succeeded'])
})

it('does not turn approval, backlog, assignment or a pause into permission to start', () => {
  const effect = vi.fn()
  const tick = () => { if (reserveHostAttempt(db, attempt, ready)) effect() }
  expect(reserveHostAttempt(db, attempt, () => false)).toBeNull()
  for (const status of ['backlog', 'assigned', 'awaiting_owner', 'quality_review']) {
    db.prepare('UPDATE tasks SET status=?').run(status)
    tick()
  }
  db.exec("UPDATE tasks SET status='in_progress'; UPDATE agents SET status='paused'")
  tick()
  db.exec("UPDATE agents SET status='idle'; INSERT INTO settings(key,value) VALUES('general.task_dispatch','false')")
  tick()
  db.exec("UPDATE settings SET value='true' WHERE key='general.task_dispatch'; UPDATE workspaces SET isolation='strict'")
  tick()
  expect(effect).not.toHaveBeenCalled()
  db.exec("UPDATE workspaces SET isolation='shared'")
  tick()
  expect(effect).toHaveBeenCalledTimes(1)
})

it('holds a new claim behind an uncertain attempt and fences ownership and decision reuse', () => {
  expect(reserveHostAttempt(db, { ...attempt, tenant: 2 }, ready)).toBeNull()
  expect(reserveHostAttempt(db, { ...attempt, agent: 10 }, ready)).toBeNull()
  const first = reserveHostAttempt(db, attempt, ready)!
  db.exec(`UPDATE tasks SET metadata='{"dispatch_claim":"new"}'`)
  const next = { ...attempt, claim: 'new', decision: 'new' }
  expect(reserveHostAttempt(db, next, ready)).toBeNull()
  vi.stubEnv('MC_LOCAL_PROVIDER_HOST', 'other')
  expect(recordHostReceipt(db, first, 'succeeded')).toBe(false)
  vi.stubEnv('MC_LOCAL_PROVIDER_HOST', 'synthetic')
  expect(recordHostReceipt(db, first, 'succeeded')).toBe(true)
  expect(reserveHostAttempt(db, { ...next, decision: attempt.decision }, ready)).toBeNull()
  expect(reserveHostAttempt(db, next, ready)).toBeTruthy()
})

it('fails closed without opt-in or within an outer transaction that could roll back', () => {
  expect(db.transaction(() => reserveHostAttempt(db, attempt, ready))()).toBeNull()
  vi.stubEnv('MC_LOCAL_PROVIDER_RECEIPTS', undefined)
  expect(reserveHostAttempt(db, attempt, ready)).toBeNull()
})

it('retains the host attempt through task deletion and reconciles it after restart', () => {
  expect(reserveHostAttempt(db, attempt, ready)).toBeTruthy()
  db.exec('DELETE FROM tasks WHERE id=41')
  db.close()
  reopen()
  expect(reconcileHostReceipt(db, attempt, 'succeeded')).toBe(true)
  expect(db.prepare('SELECT state FROM local_provider_receipts').pluck().all()).toEqual(['succeeded'])
})
