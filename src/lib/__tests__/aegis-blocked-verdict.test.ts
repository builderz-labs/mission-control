import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  db: null as any,
  callOpenClawGateway: vi.fn(),
  logActivity: vi.fn(),
  broadcast: vi.fn(),
  syncTaskOutbound: vi.fn(),
}))

vi.mock('../db', () => ({
  getDatabase: () => h.db,
  db_helpers: { logActivity: h.logActivity },
}))

vi.mock('../config', () => ({
  config: {
    openclawHome: 'C:/openclaw',
    openclawStateDir: 'C:/openclaw',
  },
}))

vi.mock('../openclaw-gateway', () => ({
  callOpenClawGateway: h.callOpenClawGateway,
}))

vi.mock('../command', () => ({
  runOpenClaw: vi.fn(),
}))

vi.mock('../sessions', () => ({
  getAllGatewaySessions: vi.fn(),
}))

vi.mock('../transcript-parser', () => ({
  readSessionJsonl: vi.fn(),
  parseJsonlTranscript: vi.fn(() => []),
}))

vi.mock('../event-bus', () => ({
  eventBus: {
    broadcast: h.broadcast,
  },
}))

vi.mock('../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('../github', () => ({
  fetchIssues: async () => [{
    number: 1, title: 'Updated title', state: 'open', updated_at: '2026-01-01T00:00:00Z',
    labels: [{ name: 'mc:assigned' }],
  }],
}))

vi.mock('../github-sync-engine', () => ({
  syncTaskOutbound: h.syncTaskOutbound,
}))

import { dispatchAssignedTasks, parseReviewVerdict, reconcileDeferredTaskCompletions, requeueStaleTasks, runAegisReviews } from '../task-dispatch'

let directory: string
function seed(text: string | null) {
  directory = mkdtempSync(join(tmpdir(), 'mc-held-'))
  h.db = new Database(join(directory, 'tasks.db'))
  h.db.exec(`
    CREATE TABLE workspaces (id INTEGER, isolation TEXT);
    CREATE TABLE projects (id INTEGER, workspace_id INTEGER, ticket_prefix TEXT);
    CREATE TABLE agents (id INTEGER, name TEXT, workspace_id INTEGER, config TEXT, runtime_type TEXT, status TEXT, last_seen INTEGER);
    CREATE TABLE gateways (status TEXT);
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY, title TEXT, description TEXT, estimated_hours INTEGER, status TEXT, priority TEXT, resolution TEXT,
      assigned_to TEXT, workspace_id INTEGER, project_id INTEGER, project_ticket_no INTEGER,
      metadata TEXT, outcome TEXT, completed_at INTEGER, created_at INTEGER DEFAULT 0, dispatch_attempts INTEGER DEFAULT 0, error_message TEXT, updated_at INTEGER
    );
    INSERT INTO agents (id, name, workspace_id, status) VALUES (1, 'worker', 1, 'offline');
    CREATE TABLE quality_reviews (task_id INTEGER, reviewer TEXT, status TEXT, notes TEXT, workspace_id INTEGER);
    CREATE TABLE comments (task_id INTEGER, author TEXT, content TEXT, created_at INTEGER, workspace_id INTEGER);
  `)
  h.db.prepare("INSERT INTO workspaces (id, isolation) VALUES (1, 'shared')").run()
  h.db.prepare("INSERT INTO gateways (status) VALUES ('online')").run()
  h.db.prepare(`
    INSERT INTO tasks (id, title, description, status, priority, resolution, assigned_to, workspace_id,
      project_id, project_ticket_no, dispatch_attempts, error_message, updated_at)
    VALUES (1, 'Collect evidence', 'Pull the evidence file', 'review', 'high', 'Could not open the portal',
      'worker', 1, NULL, NULL, 1, NULL, 0)
  `).run()
  h.callOpenClawGateway.mockReset()
  h.callOpenClawGateway.mockResolvedValue({ payloads: [{ text }] })
  h.logActivity.mockReset()
  h.broadcast.mockReset()
  h.syncTaskOutbound.mockReset()
}

function task() {
  return h.db.prepare('SELECT status, dispatch_attempts, error_message FROM tasks WHERE id = 1').get() as {
    status: string
    dispatch_attempts: number
    error_message: string | null
  }
}

describe('Aegis blocked verdict', () => {
  beforeEach(() => {
    seed('VERDICT: BLOCKED\nNOTES: needs access to the evidence portal')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    h.db.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function park() {
    h.db.exec("UPDATE tasks SET status = 'awaiting_owner', error_message = 'Need access', updated_at = 0 WHERE id = 1")
  }

  it.each(['timeout', 'accepted'])('keeps a worker hold across late dispatch %s and database reopen', async (result) => {
    h.db.exec("UPDATE tasks SET status = 'assigned'")
    h.callOpenClawGateway.mockImplementationOnce(async () => {
      park()
      if (result === 'timeout') throw new Error('timeout')
      return { status: 'accepted', runId: 'stale' }
    })
    await dispatchAssignedTasks()
    expect(h.callOpenClawGateway).toHaveBeenCalledTimes(1)
    h.db.close()
    h.db = new Database(join(directory, 'tasks.db'))
    await requeueStaleTasks()
    await reconcileDeferredTaskCompletions()
    await runAegisReviews()
    await dispatchAssignedTasks()
    expect(task()).toEqual({ status: 'awaiting_owner', dispatch_attempts: 1, error_message: 'Need access' })
    expect(JSON.parse(h.db.prepare('SELECT metadata FROM tasks').get().metadata)).not.toHaveProperty('dispatch_run_id')
    expect(h.callOpenClawGateway).toHaveBeenCalledTimes(1)
    expect(h.broadcast).toHaveBeenCalledTimes(1)
    h.db.exec("UPDATE tasks SET status = 'assigned'")
    await dispatchAssignedTasks()
    expect(h.callOpenClawGateway).toHaveBeenCalledTimes(2)
  })

  it('keeps a worker hold when direct completion arrives late', async () => {
    h.db.exec(`
      DELETE FROM gateways;
      UPDATE agents SET config = '{"dispatchModel":"local/test"}';
      UPDATE tasks SET status = 'assigned';
    `)
    vi.stubGlobal('fetch', vi.fn(async () => {
      park()
      return Response.json({ choices: [{ message: { content: 'Late completion' } }] })
    }))
    await dispatchAssignedTasks()
    expect(fetch).toHaveBeenCalledOnce()
    expect(task().status).toBe('awaiting_owner')
    expect(h.db.prepare('SELECT resolution FROM tasks').get()).toEqual({ resolution: 'Could not open the portal' })
  })

  it('timestamps automatic approval', async () => {
    h.callOpenClawGateway.mockResolvedValue({ payloads: [{ text: 'VERDICT: APPROVED' }] })
    await runAegisReviews()
    expect(task().status).toBe('done')
    expect(h.db.prepare('SELECT completed_at FROM tasks').get()).toEqual({ completed_at: expect.any(Number) })
  })

  it('syncs a newer GitHub issue without releasing an owner hold', async () => {
    const { pullFromGitHub } = await vi.importActual<typeof import('../github-sync-engine')>('../github-sync-engine')
    park()
    h.db.exec(`
      CREATE TABLE github_syncs (repo, last_synced_at, issue_count, sync_direction, status, project_id,
        changes_pushed, changes_pulled, workspace_id, created_at);
      ALTER TABLE tasks ADD COLUMN github_synced_at INTEGER;
      ALTER TABLE tasks ADD COLUMN github_repo TEXT DEFAULT 'test/repo';
      ALTER TABLE tasks ADD COLUMN github_issue_number INTEGER DEFAULT 1;
    `)
    const result = await pullFromGitHub({ id: 1, github_repo: 'test/repo', github_sync_enabled: 1 }, 1)
    expect(result.pulled).toBe(1)
    expect(h.db.prepare('SELECT title FROM tasks').get()).toEqual({ title: 'Updated title' })
    expect(task().status).toBe('awaiting_owner')
  })

  it('ignores a timeout from the attempt before resume', async () => {
    h.db.exec("UPDATE tasks SET status = 'assigned'")
    h.callOpenClawGateway.mockImplementationOnce(async () => {
      park()
      h.db.exec("UPDATE tasks SET status = 'assigned'")
      h.callOpenClawGateway.mockResolvedValueOnce({ status: 'accepted', runId: 'new-run' })
      await dispatchAssignedTasks()
      throw new Error('late timeout')
    })
    await dispatchAssignedTasks()
    expect(h.callOpenClawGateway).toHaveBeenCalledTimes(2)
    expect(task().status).toBe('in_progress')
    expect(task().dispatch_attempts).toBe(1)
    expect(JSON.parse(h.db.prepare('SELECT metadata FROM tasks').get().metadata).dispatch_run_id).toBe('new-run')
  })

  it('does not promote a deferred result over a resumed run', async () => {
    h.db.exec(`UPDATE tasks SET status = 'in_progress', metadata = '{"async_state":"pending","dispatch_run_id":"old"}'`)
    const check = await reconcileDeferredTaskCompletions({ waitForRun: async () => {
      park()
      h.db.exec("UPDATE tasks SET status = 'assigned'")
      h.callOpenClawGateway.mockResolvedValueOnce({ status: 'accepted', runId: 'new-run' })
      await dispatchAssignedTasks()
      return { complete: true, text: 'Old result' }
    } })
    expect(check.checked).toBe(1)
    expect(check.promoted).toBe(0)
    expect(task().status).toBe('in_progress')
  })

  it.each([1, 4])('does not requeue a freshly reclaimed task after %i prior attempts', async (attempts) => {
    h.db.prepare("UPDATE tasks SET status = 'in_progress', dispatch_attempts = ?").run(attempts)
    const prepare = h.db.prepare.bind(h.db)
    // Interleave another connection after the stale SELECT, before recovery writes.
    const spy = vi.spyOn(h.db, 'prepare').mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes('UPDATE tasks')) {
        spy.mockRestore()
        const other = new Database(join(directory, 'tasks.db'))
        other.exec(`
          UPDATE tasks SET status = 'awaiting_owner';
          UPDATE tasks SET status = 'assigned';
          UPDATE tasks SET status = 'in_progress', updated_at = unixepoch(), metadata = '{"dispatch_claim":"new"}';
        `)
        other.close()
      }
      return prepare(...args)
    })
    await requeueStaleTasks()
    expect(task()).toMatchObject({ status: 'in_progress', dispatch_attempts: attempts })
    expect(h.db.prepare('SELECT metadata FROM tasks').get()).toEqual({ metadata: '{"dispatch_claim":"new"}' })
    expect(h.broadcast).not.toHaveBeenCalled()
  })

  it('still retries a transient dispatch failure', async () => {
    h.db.exec("UPDATE tasks SET status = 'assigned'")
    h.callOpenClawGateway.mockRejectedValueOnce(new Error('timeout'))
    await dispatchAssignedTasks()
    expect(task()).toMatchObject({ status: 'assigned', dispatch_attempts: 2, error_message: 'timeout' })
    await dispatchAssignedTasks()
    expect(h.callOpenClawGateway).toHaveBeenCalledTimes(2)
  })

  it.each(['REJECTED', 'APPROVED', 'timeout'])('discards late Aegis %s after a hold', async (result) => {
    h.callOpenClawGateway.mockImplementationOnce(async () => {
      park()
      if (result === 'timeout') throw new Error('timeout')
      return { payloads: [{ text: 'VERDICT: ' + result }] }
    })
    await runAegisReviews()
    expect(task()).toEqual({ status: 'awaiting_owner', dispatch_attempts: 1, error_message: 'Need access' })
    expect(h.db.prepare('SELECT * FROM quality_reviews').all()).toEqual([])
    expect(h.broadcast).toHaveBeenCalledTimes(1)
  })

  it('parks a blocked task in awaiting_owner without requeueing it or counting an attempt', async () => {
    h.db.exec(`UPDATE tasks SET metadata = '{"async_state":"completed","dispatch_run_id":"evidence"}'`)
    const first = await runAegisReviews()
    expect(JSON.parse(h.db.prepare('SELECT metadata FROM tasks').get().metadata)).toMatchObject({
      async_state: 'completed', dispatch_run_id: 'evidence',
    })
    expect(first.message).toContain('1 blocked')

    const after = task()
    expect(after.status).toBe('awaiting_owner')
    expect(after.dispatch_attempts).toBe(1)
    expect(after.error_message).toContain('evidence portal')

    const reviews = h.db.prepare('SELECT COUNT(*) AS c FROM quality_reviews').get() as { c: number }
    expect(reviews.c).toBe(0)

    const comments = h.db.prepare("SELECT author, content FROM comments WHERE task_id = 1").all() as Array<{ author: string; content: string }>
    expect(comments).toHaveLength(1)
    expect(comments[0].author).toBe('aegis')
    expect(comments[0].content).toContain('will not be redispatched')

    const second = await runAegisReviews()
    expect(second.message).toBe('No tasks awaiting review')
    expect(h.callOpenClawGateway).toHaveBeenCalledTimes(1)

    const assigned = h.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE status = 'assigned'").get() as { c: number }
    expect(assigned.c).toBe(0)
  })

  it('still requeues a rejected task to assigned and records the rejection', async () => {
    h.callOpenClawGateway.mockResolvedValue({ payloads: [{ text: 'VERDICT: REJECTED\nNOTES: tests missing' }] })

    await runAegisReviews()

    const after = task()
    expect(after.status).toBe('assigned')
    expect(after.dispatch_attempts).toBe(2)

    const reviews = h.db.prepare('SELECT status, notes FROM quality_reviews WHERE task_id = 1').all() as Array<{ status: string; notes: string }>
    expect(reviews).toEqual([{ status: 'rejected', notes: 'tests missing' }])
  })

  it('parses BLOCKED, APPROVED and unknown text', () => {
    expect(parseReviewVerdict('VERDICT: BLOCKED\nNOTES: needs the vendor API key')).toEqual({
      status: 'blocked',
      notes: 'needs the vendor API key',
    })
    expect(parseReviewVerdict('VERDICT: APPROVED\nNOTES: looks good').status).toBe('approved')
    expect(parseReviewVerdict('no verdict here')).toEqual({
      status: 'rejected',
      notes: 'Quality check failed',
    })
  })
})

it('uses the reviewer configuration when a manual worker submits work', async () => {
  seed(null)
  h.db.exec(`DELETE FROM gateways;
    UPDATE agents SET config = '{"dispatchModel":"manual"}' WHERE name = 'worker';
    INSERT INTO agents (id, name, workspace_id, config) VALUES (2, 'aegis', 1, '{"dispatchRuntime":"direct","dispatchModel":"local/reviewer"}');`)
  const transport = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({
    choices: [{ message: { content: 'VERDICT: BLOCKED\nNOTES: awaiting owner' } }],
  })))
  vi.stubGlobal('fetch', transport)
  vi.stubEnv('LOCAL_LLM_ENDPOINT', 'http://127.0.0.1:1234/v1')
  vi.stubEnv('LOCAL_LLM_API_KEY', '')
  try {
    expect((await runAegisReviews()).message).toContain('1 blocked')
    expect(JSON.parse(String(transport.mock.calls[0][1].body)).model).toBe('reviewer')
    expect(h.callOpenClawGateway).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs() }
})
