import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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

vi.mock('../github-sync-engine', () => ({
  syncTaskOutbound: h.syncTaskOutbound,
}))

import { parseReviewVerdict, runAegisReviews } from '../task-dispatch'

function seed(text: string | null) {
  h.db = new Database(':memory:')
  h.db.exec(`
    CREATE TABLE workspaces (id INTEGER, isolation TEXT);
    CREATE TABLE projects (id INTEGER, workspace_id INTEGER, ticket_prefix TEXT);
    CREATE TABLE agents (name TEXT, workspace_id INTEGER, config TEXT);
    CREATE TABLE gateways (status TEXT);
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY, title TEXT, description TEXT, status TEXT, priority TEXT, resolution TEXT,
      assigned_to TEXT, workspace_id INTEGER, project_id INTEGER, project_ticket_no INTEGER,
      dispatch_attempts INTEGER DEFAULT 0, error_message TEXT, updated_at INTEGER
    );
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

  it('parks a blocked task in awaiting_owner without requeueing it or counting an attempt', async () => {
    const first = await runAegisReviews()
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
