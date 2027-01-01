// @vitest-environment node
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { User } from '../auth'
import { runMigrations } from '../migrations'
import { decide, history, openThread, save, seen } from '../thread-store'

const principal: User = {
  id: 1,
  username: 'operator',
  display_name: 'Operator',
  role: 'operator',
  workspace_id: 1,
  tenant_id: 1,
  created_at: 1,
  updated_at: 1,
  last_login_at: null,
}
const human: User = { ...principal, authenticatedByProxy: true }
const agent: User = { ...principal, id: -1, agent_id: 1, agent_name: 'Atlas' }

it.each([
  ['original 058', false, false],
  ['expanded 058', true, true],
  ['send IDs only', true, false],
  ['timestamp only', false, true],
] as const)('upgrades populated %s without losing receipts or replaying decisions', (_, ids, timestamp) => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-chat-upgrade-'))
  const path = join(dir, 'fixture.db')
  let db = new Database(path)
  try {
    runMigrations(db)
    // Keep 058 marked applied. Reconstruct both PR schemas and both partial shapes.
    db.exec("DELETE FROM schema_migrations WHERE id='060_chat_send_receipts'")
    if (!ids) db.exec('DROP TABLE chat_send_ids')
    if (!timestamp) db.exec('ALTER TABLE chat_turns DROP COLUMN decided_at')
    db.exec("INSERT INTO agents(id,name,role,workspace_id) VALUES(1,'Atlas','test',1),(2,'Mira','test',1)")
    const thread = openThread(db, human, [1, 2])
    const input = { thread, recipient: 'a1', body: 'review', nonce: 'ask', gateway: false }
    const { id: parent } = save(db, human, input)
    seen(db, agent, thread, [parent], 1)
    const { id } = save(db, agent, {
      thread,
      recipient: 'a2',
      parent,
      body: 'pass',
      nonce: 'next',
      gateway: true,
    })
    const insert = "INSERT INTO chat_send_ids VALUES(1,1,'original','agent_Atlas',77)"
    if (ids) db.exec(insert)
    const prior = save(db, human, { ...input, nonce: 'prior' })
    const approved = save(db, agent, {
      thread,
      recipient: 'a2',
      parent: prior.id,
      body: 'approved',
      nonce: 'approved',
      gateway: true,
    })
    db.prepare("UPDATE chat_turns SET state='offline', decided_by=1 WHERE id=?").run(approved.id)
    if (timestamp) db.prepare('UPDATE chat_turns SET decided_at=123 WHERE id=?').run(approved.id)
    const before = db.prepare('SELECT * FROM chat_changes ORDER BY seq').all()
    db.close()
    db = new Database(path)
    runMigrations(db)
    expect(db.prepare('SELECT * FROM chat_changes ORDER BY seq').all()).toEqual(before)
    expect(db.prepare('SELECT * FROM chat_receipts').all()).toEqual([
      { turn: parent, actor: 'a1', replied: 0 },
    ])
    expect(history(db, human, thread).rows).toMatchObject([
      { id: parent, body: 'review', decided_at: null },
      { id, body: 'pass', state: 'approval', decided_at: null },
      { id: prior.id },
      { id: approved.id, state: 'offline', decided_by: 1, decided_at: timestamp ? 123 : null },
    ])
    if (!ids) db.exec(insert)
    expect(() => db.exec(insert)).toThrow(/UNIQUE/)
    decide(db, human, thread, id, 'deny')
    decide(db, human, thread, approved.id, 'retry')
    db.close()
    db = new Database(path)
    runMigrations(db)
    expect(save(db, human, input)).toEqual({ id: parent, fresh: false })
    expect(() => decide(db, human, thread, id, 'approve')).toThrow()
    expect(history(db, human, thread).rows).toMatchObject([
      { id: parent },
      { id, state: 'denied', decided_by: 1, decided_at: expect.any(Number) },
      { id: prior.id },
      { id: approved.id, state: 'queued', decided_by: 1, decided_at: timestamp ? 123 : null },
    ])
    expect(db.prepare('SELECT * FROM chat_send_ids').all()).toEqual([
      { workspace: 1, actor: 1, nonce: 'original', conversation: 'agent_Atlas', message: 77 },
    ])
    expect(
      db.prepare("SELECT id FROM schema_migrations WHERE id='060_chat_send_receipts'").get(),
    ).toBeDefined()
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
  } finally {
    if (db.open) db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
