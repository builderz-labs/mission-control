import Database from 'better-sqlite3'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  database: null as unknown,
  auth: vi.fn(),
  readLimiter: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireRole: mocks.auth }))
vi.mock('@/lib/db', () => ({ getDatabase: () => mocks.database }))
vi.mock('@/lib/rate-limit', () => ({ readLimiter: mocks.readLimiter }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

const NOW = 1_800_000_000
const workspaceId = 7
let db: Database.Database

function request(query = '') {
  return new NextRequest(`http://localhost/api/performance${query}`)
}

function insertTask(input: {
  id: number
  workspaceId?: number
  createdAt: number
  completedAt?: number | null
  status?: string
  outcome?: string | null
  retryCount?: number
  errorMessage?: string | null
}) {
  db.prepare(`INSERT INTO tasks
    (id, workspace_id, created_at, completed_at, status, outcome, retry_count, error_message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, input.workspaceId ?? workspaceId, input.createdAt, input.completedAt ?? null,
      input.status ?? 'done', input.outcome ?? null, input.retryCount ?? 0, input.errorMessage ?? null)
}

function insertRun(input: {
  id: string
  taskId: string
  workspaceId?: number
  agentName?: string
  provider?: string | null
  model?: string | null
  status?: string
  outcome?: string | null
  startedAt: string
  endedAt?: string | null
  costUsd?: number | null
}) {
  db.prepare(`INSERT INTO runs
    (id, workspace_id, task_id, agent_name, provider, model, status, outcome, started_at, ended_at, cost_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, input.workspaceId ?? workspaceId, input.taskId, input.agentName ?? 'Aegis',
      input.provider ?? null, input.model ?? null, input.status ?? 'completed', input.outcome ?? null,
      input.startedAt, input.endedAt ?? null, input.costUsd ?? null)
}

async function getPerformance(query = '') {
  const { GET } = await import('@/app/api/performance/route')
  return GET(request(query))
}

describe('GET /api/performance', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.setSystemTime(new Date(NOW * 1000))
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, assigned_to TEXT DEFAULT 'Aegis', created_at INTEGER NOT NULL,
        completed_at INTEGER, status TEXT NOT NULL, outcome TEXT, retry_count INTEGER DEFAULT 0,
        error_message TEXT
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, workspace_id INTEGER NOT NULL, task_id TEXT, agent_id TEXT DEFAULT 'Aegis', agent_name TEXT,
        provider TEXT, model TEXT, status TEXT NOT NULL, outcome TEXT, started_at TEXT NOT NULL,
        ended_at TEXT, cost_usd REAL
      );
      CREATE TABLE agents (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, workspace_id INTEGER NOT NULL,
        runtime_type TEXT, config TEXT, hidden INTEGER DEFAULT 0
      );
    `)
    mocks.database = db
    mocks.auth.mockReturnValue({ user: { id: 1, username: 'operator', role: 'viewer', workspace_id: workspaceId } })
    mocks.readLimiter.mockReturnValue(null)
  })

  afterEach(() => {
    db.close()
    mocks.database = null
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('uses the seven day default and includes the lower time boundary only for done tasks in this workspace', async () => {
    const boundary = NOW - 7 * 86_400
    insertTask({ id: 1, createdAt: boundary, completedAt: boundary + 20, outcome: 'success' })
    insertTask({ id: 2, createdAt: boundary - 1, completedAt: boundary + 40, outcome: 'success' })
    insertTask({ id: 3, createdAt: NOW + 1, completedAt: NOW + 10, outcome: 'success' })
    insertTask({ id: 4, createdAt: NOW - 100, completedAt: NOW - 50, status: 'in_progress', outcome: 'success' })
    insertTask({ id: 5, workspaceId: 99, createdAt: NOW - 100, completedAt: NOW - 50, outcome: 'success' })

    const response = await getPerformance()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.total).toBe(2)
    expect(body.completed).toBe(1)
    expect(body.metrics).toMatchObject({ success: 1, failed: 0, partial: 0, abandoned: 0, unknown: 0, latencySamples: 1 })
  })

  it('aggregates recorded outcomes, interventions, latency and one scoped run receipt per completed task', async () => {
    insertTask({ id: 11, createdAt: NOW - 300, completedAt: NOW - 200, outcome: 'success' })
    insertTask({ id: 12, createdAt: NOW - 250, completedAt: NOW - 50, outcome: 'failed', retryCount: 2 })
    insertTask({ id: 13, createdAt: NOW - 100, completedAt: NOW - 30, outcome: null, errorMessage: 'operator intervention' })
    insertRun({ id: 'run-11', taskId: '11', provider: 'anthropic', model: 'anthropic/claude-sonnet-4-6', startedAt: new Date((NOW - 290) * 1000).toISOString(), endedAt: new Date((NOW - 210) * 1000).toISOString(), costUsd: 0.4 })
    insertRun({ id: 'run-12', taskId: '12', provider: 'openai', model: 'openai/gpt-4.1-mini', startedAt: new Date((NOW - 240) * 1000).toISOString(), endedAt: new Date((NOW - 70) * 1000).toISOString(), costUsd: 0.2 })
    insertRun({ id: 'foreign-run', taskId: '11', workspaceId: 99, provider: 'leak', startedAt: new Date((NOW - 280) * 1000).toISOString(), endedAt: new Date((NOW - 220) * 1000).toISOString(), costUsd: 99 })
    insertRun({ id: 'unknown-cost', taskId: '13', provider: 'openai', startedAt: new Date((NOW - 90) * 1000).toISOString(), endedAt: new Date((NOW - 40) * 1000).toISOString(), costUsd: null })

    const response = await getPerformance('?days=7')
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.total).toBe(3)
    expect(body.completed).toBe(3)
    expect(body.metrics).toMatchObject({
      success: 1, failed: 1, partial: 0, abandoned: 0, unknown: 1,
      retries: 2, interventions: 2, latencySamples: 3,
      medianSeconds: 100, costSamples: 1, meanUsd: 0.4,
    })
    expect(JSON.stringify(body)).not.toContain('foreign-run')
    expect(JSON.stringify(body)).not.toContain('leak')
  })

  it('requires a valid workspace scope for a viewer', async () => {
    mocks.auth.mockReturnValue({ user: { id: 2, username: 'orphan', role: 'viewer' } })
    const response = await getPerformance()
    expect(response.status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 })
  })

  it('rejects workspace comparisons from a confined agent key', async () => {
    mocks.auth.mockReturnValue({ user: { id: 3, username: 'agent-a', agent_name: 'agent-a', role: 'viewer', workspace_id: workspaceId } })
    const response = await getPerformance()
    expect(response.status).toBe(403)
  })

  it('marks repeated receipts ambiguous and leaves their cost out of the sample', async () => {
    insertTask({ id: 30, retryCount: 1, createdAt: NOW - 100, completedAt: NOW - 10, outcome: 'success' })
    const receipt = {
      taskId: '30', provider: 'openai', model: 'openai/gpt-4.1-mini',
      startedAt: new Date((NOW - 90) * 1000).toISOString(),
      endedAt: new Date((NOW - 20) * 1000).toISOString(), costUsd: 0.2,
    }
    insertRun({ id: 'receipt-a', ...receipt })
    insertRun({ id: 'receipt-b', ...receipt })

    const response = await getPerformance()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.ambiguous).toBe(1)
    expect(body.metrics).toMatchObject({ costSamples: 0, meanUsd: null })
  })

  it('excludes unrelated reports and preserves genuine retries with zero cost', async () => {
    insertTask({ id: 21, createdAt: NOW - 200, completedAt: NOW, outcome: 'success', retryCount: 1 })
    const run = { taskId: '21', provider: 'openai', model: 'gpt-4.1', costUsd: 0,
      startedAt: new Date((NOW - 180) * 1000).toISOString(),
      endedAt: new Date((NOW - 120) * 1000).toISOString() }
    insertRun({ ...run, id: 'a', status: 'failed' })
    insertRun({ ...run, id: 'wrong', agentName: 'Elsewhere', costUsd: 8 })
    insertRun({ ...run, id: 'wrong-task', taskId: '021', costUsd: 9 })
    insertRun({ ...run, id: 'b', outcome: 'success',
      startedAt: new Date((NOW - 110) * 1000).toISOString(),
      endedAt: new Date((NOW - 10) * 1000).toISOString() })
    db.exec(`
      INSERT INTO agents (id, name, workspace_id) VALUES (10, 'Aegis', 7), (11, 'Aegis', 8);
      UPDATE runs SET agent_id = '10' WHERE id = 'a';
      UPDATE runs SET agent_id = '11', agent_name = 'Aegis' WHERE id = 'wrong';
    `)
    const body = await (await getPerformance('?days=1')).json()
    expect(body.agents).toEqual([{ id: 10, name: 'Aegis', constraint: null }])
    expect(body.metrics).toMatchObject({ costSamples: 1, meanUsd: 0, retries: 1 })
    expect(body.providers).toMatchObject([{ name: 'openai/gpt-4.1', samples: 1, recentSuccess: true }])
  })

  it('rejects unsupported time windows', async () => {
    for (const days of ['0', '2', '31', 'garbage']) {
      const response = await getPerformance(`?days=${days}`)
      expect(response.status).toBe(400)
    }
  })
})
