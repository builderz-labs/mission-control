import type Database from 'better-sqlite3'
import type { User } from './auth'

type DB = Database.Database
export function installThreads(db: DB) {
  db.exec(`
    CREATE TABLE chat_send_ids (
      workspace INTEGER NOT NULL, actor INTEGER NOT NULL, nonce TEXT NOT NULL,
      conversation TEXT NOT NULL, message INTEGER NOT NULL, PRIMARY KEY(workspace,actor,nonce)
    );
    CREATE TABLE chat_threads (
      id INTEGER PRIMARY KEY, workspace INTEGER NOT NULL, owner INTEGER NOT NULL,
      roster TEXT NOT NULL, UNIQUE(workspace, owner, roster)
    );
    CREATE TABLE chat_members (
      thread INTEGER NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      actor TEXT NOT NULL, PRIMARY KEY(thread, actor)
    );
    CREATE INDEX chat_inbox ON chat_members(actor, thread);
    CREATE TABLE chat_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL REFERENCES chat_threads(id),
      sender TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL, nonce TEXT NOT NULL,
      parent INTEGER REFERENCES chat_turns(id), state TEXT NOT NULL, created INTEGER DEFAULT (unixepoch()),
      lease INTEGER DEFAULT (unixepoch()+120), reply TEXT, mode INTEGER NOT NULL, tools INTEGER DEFAULT 0, task INTEGER, run TEXT, decided_by INTEGER, decided_at INTEGER,
      UNIQUE(thread,sender,nonce)
    );
    CREATE TABLE chat_receipts (
      turn INTEGER REFERENCES chat_turns(id) ON DELETE CASCADE, actor TEXT, replied INTEGER NOT NULL,
      PRIMARY KEY(turn,actor)
    );
    CREATE TABLE chat_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER, turn INTEGER);
    CREATE INDEX chat_replay ON chat_changes(thread,seq);
    CREATE TRIGGER chat_insert AFTER INSERT ON chat_turns BEGIN
      INSERT INTO chat_changes(thread,turn) VALUES(new.thread,new.id);
    END;
    CREATE TRIGGER chat_change AFTER UPDATE ON chat_turns BEGIN
      DELETE FROM chat_changes WHERE turn=new.id;
      INSERT INTO chat_changes(thread,turn) VALUES(new.thread,new.id);
    END;
    CREATE UNIQUE INDEX chat_changed_turn ON chat_changes(turn);
    CREATE INDEX chat_history ON chat_turns(thread,id);
    CREATE UNIQUE INDEX chat_one_handoff ON chat_turns(parent) WHERE parent IS NOT NULL;
  `)
}

export class ThreadError extends Error {}
export function check(value: unknown, message = 'Thread unavailable'): asserts value {
  if (!value) throw new ThreadError(message)
}

export function identity(user: User) {
  check(user.workspace_id > 0)
  if (user.agent_id && user.agent_id > 0 && user.id < 0) return 'a' + user.agent_id
  check(user.id > 0 && !user.agent_name && ('sessionId' in user || user.authenticatedByProxy))
  return 'u' + user.id
}

export function member(db: DB, user: User, thread: number) {
  const actor = identity(user)
  check(
    db
      .prepare(
        `SELECT 1 FROM chat_threads t JOIN chat_members m ON m.thread=t.id
    WHERE t.id=? AND t.workspace=? AND m.actor=?`,
      )
      .get(thread, user.workspace_id, actor),
  )
  if (user.agent_id)
    check(
      db.prepare('SELECT 1 FROM agents WHERE id=? AND workspace_id=?').get(user.agent_id, user.workspace_id),
    )
  return actor
}

export function openThread(db: DB, user: User, ids: number[]) {
  const owner = identity(user)
  check(owner.startsWith('u'))
  const roster = [...new Set(ids)].sort((a, b) => a - b)
  check(roster.length && roster.length <= 8)
  for (const id of roster)
    check(db.prepare('SELECT 1 FROM agents WHERE id=? AND workspace_id=?').get(id, user.workspace_id))
  const key = JSON.stringify(roster)
  db.prepare('INSERT OR IGNORE INTO chat_threads(workspace,owner,roster) VALUES(?,?,?)').run(
    user.workspace_id,
    user.id,
    key,
  )
  const { id } = db
    .prepare('SELECT id FROM chat_threads WHERE workspace=? AND owner=? AND roster=?')
    .get(user.workspace_id, user.id, key) as { id: number }
  for (const actor of [owner, ...roster.map((n) => 'a' + n)]) {
    db.prepare('INSERT OR IGNORE INTO chat_members(thread,actor) VALUES(?,?)').run(id, actor)
  }
  return id
}

export function inbox(db: DB, user: User) {
  const actor = identity(user)
  return db
    .prepare(
      `SELECT t.id,t.owner,t.roster,
    (SELECT count(*) FROM chat_turns x LEFT JOIN chat_receipts r ON r.turn=x.id AND r.actor=m.actor
      WHERE x.thread=t.id AND ((x.sender<>m.actor AND r.turn IS NULL) OR
      (x.state='replied' AND x.reply IS NOT NULL AND coalesce(r.replied,0)=0 AND x.recipient<>m.actor))) unread,
    (SELECT max(id) FROM chat_turns x WHERE x.thread=t.id) latest
    FROM chat_threads t JOIN chat_members m ON m.thread=t.id
    WHERE t.workspace=? AND m.actor=? ORDER BY latest DESC,t.id DESC`,
    )
    .all(user.workspace_id, actor)
}

export function history(db: DB, user: User, thread: number, before?: number, after?: number) {
  member(db, user, thread)
  const { cursor } = db
    .prepare('SELECT coalesce(max(seq),0) cursor FROM chat_changes WHERE thread=?')
    .get(thread) as { cursor: number }
  const rows = db
    .prepare(
      `SELECT id,sender,recipient,body,state,created,parent,reply,tools,task,decided_by,decided_at
    ,seq FROM chat_turns x JOIN chat_changes c ON c.turn=x.id
    WHERE x.thread=? AND id<? AND seq>? ORDER BY ${after ? 'seq ASC' : 'id DESC'} LIMIT 101`,
    )
    .all(thread, before ?? Number.MAX_SAFE_INTEGER, after ?? 0)
  const page = rows.slice(0, 100)
  return {
    cursor: after && rows.length > 100 ? (page[99] as { seq: number }).seq : cursor,
    rows: after ? page : page.reverse(),
    more: rows.length > 100,
  }
}

export function seen(db: DB, user: User, thread: number, ids: number[], cursor: number) {
  const actor = member(db, user, thread)
  const receipt = db.prepare(`INSERT INTO chat_receipts(turn,actor,replied)
    SELECT x.id,?,x.state='replied' AND x.reply IS NOT NULL FROM chat_turns x
    JOIN chat_changes c ON c.turn=x.id WHERE x.thread=? AND x.id=? AND c.seq<=?
    ON CONFLICT(turn,actor) DO UPDATE SET replied=max(replied,excluded.replied)`)
  const delivered = db.prepare(
    "UPDATE chat_turns SET state='delivered' WHERE thread=? AND recipient=? AND id=? AND state='saved'",
  )
  for (const id of ids) {
    if (receipt.run(actor, thread, id, cursor).changes) delivered.run(thread, actor, id)
  }
}

export type Send = {
  thread: number
  recipient: string
  body: string
  nonce: string
  parent?: number
  gateway: boolean
}
export function save(db: DB, user: User, input: Send) {
  const { thread, recipient, body, nonce, parent, gateway } = input
  const sender = member(db, user, thread)
  check(
    sender !== recipient &&
      db.prepare('SELECT 1 FROM chat_members WHERE thread=? AND actor=?').get(thread, recipient),
  )
  const bot = sender.startsWith('a')
  check(!gateway || recipient.startsWith('a'))
  check(bot === !!parent, 'Agents must reply to an addressed turn')
  const existing = db
    .prepare('SELECT * FROM chat_turns WHERE thread=? AND sender=? AND nonce=?')
    .get(thread, sender, nonce) as (Send & { id: number; mode: number }) | undefined
  if (existing) {
    check(
      existing.body === body &&
        existing.recipient === recipient &&
        (existing.parent ?? undefined) === parent &&
        Boolean(existing.mode) === gateway,
      'Send key already used',
    )
    return { id: existing.id, fresh: false }
  }
  if (parent) {
    const source = db
      .prepare(
        "SELECT sender FROM chat_turns WHERE id=? AND thread=? AND recipient=? AND state IN ('saved','delivered','replied','accepted','streaming') AND NOT EXISTS (SELECT 1 FROM chat_turns child WHERE child.parent=chat_turns.id)",
      )
      .get(parent, thread, sender) as { sender: string } | undefined
    check(source && (source.sender.startsWith('u') || recipient.startsWith('u')), 'Handoff limit reached')
    db.prepare("UPDATE chat_turns SET state='replied' WHERE id=? AND state IN ('saved','delivered')").run(
      parent,
    )
  }
  const state = gateway ? (bot ? 'approval' : 'queued') : 'saved'
  const result = db
    .prepare(
      'INSERT INTO chat_turns(thread,sender,recipient,body,nonce,parent,state,mode) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(thread, sender, recipient, body, nonce, parent ?? null, state, Number(gateway))
  return { id: Number(result.lastInsertRowid), fresh: true }
}

export function decide(db: DB, user: User, thread: number, id: number, action: 'approve' | 'deny' | 'retry') {
  check(member(db, user, thread).startsWith('u'))
  const next = action === 'deny' ? 'denied' : 'queued'
  const previous = action === 'retry' ? 'offline' : 'approval'
  check(
    db
      .prepare(
        // Retrying a pre-060 decision must preserve its unknown decision time.
        `UPDATE chat_turns SET state=?,lease=unixepoch()+120,
           decided_by=coalesce(decided_by,?),
           decided_at=CASE WHEN decided_by IS NULL THEN unixepoch() ELSE decided_at END
         WHERE id=? AND thread=? AND state=? AND (state<>'approval' OR created+86400>unixepoch())`,
      )
      .run(next, user.id, id, thread, previous).changes,
    'Decision already recorded or retry unsafe',
  )
}

export function taskSource(db: DB, user: User, id: number) {
  const row = db.prepare('SELECT thread,task FROM chat_turns WHERE id=?').get(id) as
    { thread: number; task: number | null } | undefined
  check(row && member(db, user, row.thread).startsWith('u'))
  return row
}

// A pre-send lease may safely return to retryable. Once a send has started,
// lack of a receipt is ambiguous and must never trigger automatic redelivery.
export function recover(db: DB, user: User, thread: number) {
  member(db, user, thread)
  db.prepare(
    "UPDATE chat_turns SET state='expired' WHERE thread=? AND state='approval' AND created+86400<=unixepoch()",
  ).run(thread)
  db.prepare(
    `UPDATE chat_turns SET state=CASE WHEN state='queued' THEN 'offline' ELSE 'unknown' END
    WHERE thread=? AND lease<unixepoch() AND state IN ('queued','sending','accepted','streaming')`,
  ).run(thread)
}
