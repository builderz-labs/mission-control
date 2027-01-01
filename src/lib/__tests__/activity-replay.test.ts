// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { GET } from '@/app/api/activities/replay/route'
import type { Replay } from '@/lib/activity-replay'

const auth = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth', () => ({ requireRole: auth }))
vi.mock('@/lib/db', () => ({
  getDatabase: () => ({
    prepare: db.prepare.bind(db),
    transaction: (read: () => unknown) => read,
  }),
}))

let db: DatabaseSync
const viewer = { workspace_id: 7, sessionId: 3, role: 'viewer' }
const get = (query: string) => GET(new NextRequest('http://localhost/api/activities/replay?' + query))

beforeEach(() => {
  auth.mockReturnValue({ user: viewer })
  db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE tasks(id INTEGER, workspace_id INTEGER, title TEXT, status TEXT, metadata TEXT);
    CREATE TABLE activities(id INTEGER, workspace_id INTEGER, entity_type TEXT, entity_id INTEGER,
      created_at INTEGER, actor TEXT, type TEXT, data TEXT);
    CREATE TABLE quality_reviews(id INTEGER, workspace_id INTEGER, task_id INTEGER, created_at INTEGER,
      reviewer TEXT, status TEXT);
    CREATE TABLE runs(id TEXT, workspace_id INTEGER, task_id TEXT, started_at TEXT, ended_at TEXT,
      agent_name TEXT, agent_id TEXT, cost_usd REAL, status TEXT, provider TEXT, model TEXT, outcome TEXT, git_commit TEXT);
    CREATE TABLE token_usage(id INTEGER, workspace_id INTEGER, task_id INTEGER, created_at INTEGER,
      agent_name TEXT, cost_usd REAL, model TEXT, input_tokens INTEGER, output_tokens INTEGER);
    CREATE TABLE missions(id INTEGER, workspace_id INTEGER, goal TEXT);
    CREATE TABLE mission_tasks(workspace_id INTEGER, mission_id INTEGER, step_index INTEGER, task_id INTEGER, created_at INTEGER, superseded_at INTEGER);
    CREATE TABLE mission_events(id INTEGER, workspace_id INTEGER, mission_id INTEGER, version INTEGER, action TEXT, actor TEXT, created_at INTEGER, plan_snapshot TEXT);
    INSERT INTO tasks VALUES (1,7,'Release notes','awaiting_owner','{"async_state":"unconfirmed","async_reconciliation":"manual_required","private":"excluded"}'),
      (2,8,'excluded','done',NULL), (3,7,'Other task','done','{}');
    INSERT INTO missions VALUES (4,7,'Publish notes'), (5,8,'excluded');
    INSERT INTO mission_tasks(workspace_id,mission_id,step_index,task_id,created_at) VALUES (7,4,0,1,3),(7,4,1,2,3),(7,4,2,99,3),(8,4,3,3,3);
    INSERT INTO mission_events VALUES (1,7,4,2,'approve','Owner',2,'{"goal":"Check release","budgetUsd":10,"steps":[{"title":"excluded"}]}'),
      (2,8,4,1,'edit','excluded',1,NULL);
    INSERT INTO activities VALUES
      (1,7,'task',1,5,'Owner','task_assigned','{"assigned_to":"Ada","private":"excluded"}'),
      (2,7,'task',1,5,'scheduler','task_dispatched','{"agent":"Ada"}'),
      (3,7,'task',1,7,'scheduler','task_deferred_dispatch_unreconcilable','{"dispatch_session_id":"excluded"}'),
      (4,7,'task',1,8,'Ada','task_agent_completed','{"response_length":13}'),
      (5,7,'task',1,11,'Owner','task_updated','{"oldStatus":"review","newStatus":"done"}'),
      (6,7,'task',1,11,'Owner','task_updated','malformed'),
      (7,7,'task',1,11,'excluded','quality_review','{}'),
      (8,7,'task',1,11,'excluded','browser_acknowledged','{}'),
      (9,7,'task',2,1,'excluded','task_created','{}'),
      (10,7,'agent',1,1,'excluded','task_created','{}'),
      (11,8,'task',1,1,'excluded','task_created','{}'),
      (12,7,'task',3,1,'excluded','task_created','{}');
    INSERT INTO quality_reviews VALUES (1,7,1,10,'Reviewer','approved'), (2,8,1,10,'excluded','approved');
    INSERT INTO runs VALUES
      ('r1',7,'1','1970-01-01T00:00:06Z','1970-01-01T00:00:09Z','Ada','a',0,'completed','Local','Model A','partial','abc123'),
      ('r2',7,'01','1970-01-01T00:00:06Z',NULL,'excluded','a',5,'completed',NULL,NULL,NULL,NULL),
      ('r3',8,'1','1970-01-01T00:00:06Z',NULL,'excluded','a',5,'completed',NULL,NULL,NULL,NULL),
      ('r4',7,'1','unavailable',NULL,NULL,'b',NULL,'pending',NULL,NULL,NULL,NULL);
    INSERT INTO token_usage VALUES (1,7,1,7,'Ada',0.012,'Model A',100,20),(2,8,1,7,'excluded',9,'Model B',20,30);
    PRAGMA query_only=ON;
  `)
})

afterEach(() => db.close())

describe('read-only activity replay', () => {
  it('scopes every source and keeps assignment, intent, acceptance, review and report distinct', async () => {
    const response = await get('mission=4&workspace_id=8')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    const body: Replay = await response.json()
    expect(JSON.stringify(body)).not.toContain('excluded')
    expect(body.holds).toEqual([{ id: 1, state: 'unconfirmed' }])
    expect(body.entries.map((e) => e.at)).toEqual([2000,3000,5000,5000,7000,7000,8000,9000,10000,11000,11000])
    expect(body.entries.map((e) => e.decision)).toEqual([
      'Mission · approve', 'Task linked to step 1', 'Task assigned', 'Dispatch requested',
      'Dispatch accepted', 'Token usage reported', 'Agent response recorded', 'Run reported · completed',
      'Quality review · approved', 'Task updated', 'Task updated',
    ])
    expect(body.entries[0]).toMatchObject({
      costUsd: null, changes: ['Version 2', 'Approved goal · Check release', '1 planned step', 'Approved budget · USD 10'],
    })
    expect(body.entries[2].uncertainty).toBe('Acceptance unknown')
    expect(body.entries[3].uncertainty).toBe('Acceptance unknown')
    expect(body.entries[4].uncertainty).toContain('Manual reconciliation')
    expect(body.entries[5]).toMatchObject({ costUsd: 0.012, route: 'Model A' })
    expect(body.entries[7]).toMatchObject({ costUsd: 0, route: 'Local / Model A', changes: ['Reported outcome · partial', 'Reported commit · abc123'] })
    expect(body.entries[8].uncertainty).toContain('does not verify identity')
    expect(body.entries[9].changes).toEqual(['status · review → done'])
    expect(body.entries[10].uncertainty).toBe('Field changes unavailable')

  })

  it('does not require mission tables for task reads or return mission decisions as task events', async () => {
    db.exec('PRAGMA query_only=OFF; DROP TABLE missions; DROP TABLE mission_tasks; DROP TABLE mission_events; PRAGMA query_only=ON')
    const body: Replay = await (await get('task=1')).json()
    expect((await get('mission=4')).status).toBe(404)
    expect(body.entries).toHaveLength(10)
    expect(body.entries.at(-1)).toMatchObject({ at: null, route: null, costUsd: null })
    expect(body.entries.every((e) => e.taskId === 1)).toBe(true)
    expect(JSON.stringify(body)).not.toContain('excluded')
  })

  it('keeps only evidence in the mission membership interval and excludes former holds', async () => {
    db.exec(`PRAGMA query_only=OFF;
      UPDATE mission_tasks SET created_at=7, superseded_at=9 WHERE task_id=1;
      PRAGMA query_only=ON`)
    const body: Replay = await (await get('mission=4')).json()
    expect(body.holds).toEqual([])
    expect(body.entries.map((e) => e.decision)).toEqual([
      'Mission · approve', 'Dispatch accepted', 'Task linked to step 1', 'Token usage reported', 'Agent response recorded',
    ])
    expect(body.entries[2].changes).toEqual(['Previous membership'])
  })

  it('paginates tied timestamps with stable numeric source IDs', async () => {
    db.exec(`PRAGMA query_only=OFF;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<101)
      INSERT INTO activities SELECT 100+i,7,'task',1,1,'Owner','task_created','{}' FROM n;
      PRAGMA query_only=ON`)
    const first: Replay = await (await get('task=1')).json()
    const next: Replay = await (await get('task=1&offset=100')).json()
    expect(first.hasMore).toBe(true)
    expect(first.entries.at(-1)?.id).toBe('200')
    expect(next.entries[0].id).toBe('201')
    expect(next.hasMore).toBe(false)
  })

  it.each(['task=2', 'mission=5', 'task=999'])('returns no subject outside this workspace (%s)', async (query) => {
    expect((await get(query)).status).toBe(404)
  })

  it.each(['', 'task=0', 'task=-1', 'mission=1.1', 'task=1&task=2', 'task=1&mission=4',
    'task=1&offset=-1', 'task=1&offset=1&offset=2', 'mission=9007199254740992'])('rejects invalid scope (%s)', async (query) => {
    expect((await get(query)).status).toBe(400)
  })

  it('requires an authenticated workspace-bound human viewer', async () => {
    auth.mockReturnValueOnce({ error: 'Sign in', status: 401 })
    expect((await get('task=1')).status).toBe(401)
    expect(auth).toHaveBeenCalledWith(expect.anything(), 'viewer')
    auth.mockReturnValueOnce({ user: { ...viewer, workspace_id: null } })
    expect((await get('task=1')).status).toBe(400)
    for (const user of [{ ...viewer, agent_name: 'Ada' }, { ...viewer, agent_id: 2 }, { workspace_id: 7, role: 'admin' }]) {
      auth.mockReturnValueOnce({ user })
      expect((await get('mission=4')).status).toBe(403)
    }
  })
})
