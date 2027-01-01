import Database from 'better-sqlite3'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskDetailModal } from '@/components/panels/task-board-panel'
import { PUT as bulkPut } from '@/app/api/tasks/route'
import { POST } from '@/app/api/quality-review/route'
import { PUT } from '@/app/api/tasks/[id]/route'

let db: Database.Database
let agentName: string | undefined
const gateway = vi.fn()
vi.mock('@/lib/openclaw-gateway', () => ({ callOpenClawGateway: (...args: unknown[]) => gateway(...args) }))
const broadcast = vi.fn()
vi.mock('@/lib/db', () => ({
  getDatabase: () => db,
  db_helpers: { createNotification: vi.fn(), logActivity: vi.fn() },
}))
vi.mock('@/lib/auth', () => ({ requireRole: () => ({ user: { id: 17, username: 'operator', agent_name: agentName, workspace_id: 1, role: 'operator' } }) }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast: (...args: unknown[]) => broadcast(...args) } }))
vi.mock('@/lib/mentions', () => ({ resolveMentionRecipients: () => ({ recipients: [], unresolved: [] }) }))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null }))
vi.mock('@/lib/task-dispatch', () => ({}))
vi.mock('@/lib/github-sync-engine', () => ({ syncTaskOutbound: vi.fn() }))
vi.mock('@/lib/gnap-sync', () => ({}))
vi.mock('@/lib/config', () => ({ config: {} }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/store', () => ({ useMissionControl: () => ({}) }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }))
vi.mock('@/lib/use-smart-poll', () => ({ useSmartPoll: vi.fn() }))
vi.mock('@/components/ui/agent-avatar', () => ({ AgentAvatar: () => null }))
vi.mock('@/components/chat/session-message', () => ({}))
vi.mock('@/components/markdown-renderer', () => ({}))

function put(body: unknown) {
  return PUT(new NextRequest('http://localhost/api/tasks/1', { method: 'PUT', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: '1' }) })
}

function row() {
  return db.prepare('SELECT * FROM tasks').get() as React.ComponentProps<typeof TaskDetailModal>['task']
}

beforeEach(() => {
  agentName = undefined
  broadcast.mockClear()
  db = new Database(':memory:')
  db.exec(`
    CREATE TABLE tasks AS SELECT 1 id, 1 workspace_id, 'Sample' title, 'failed' status, 'worker' assigned_to,
      'medium' priority, 'test' created_by, 1 created_at, 1 updated_at, 5 dispatch_attempts,
      'Timeout' error_message, NULL metadata, NULL project_id, NULL completed_at;
    CREATE TABLE projects (id, workspace_id, name, ticket_prefix);
    CREATE TABLE quality_reviews (id INTEGER PRIMARY KEY, task_id, workspace_id, reviewer, status, notes, created_at DEFAULT (unixepoch()));
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, action, actor, actor_id, target_type, target_id, detail, workspace_id, created_at DEFAULT (unixepoch()));
  `)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({})
    expect(url).toBe('/api/tasks/1')
    return put(JSON.parse(String(init.body)))
  }))
})

afterEach(() => {
  db.close()
  vi.unstubAllGlobals()
})

function showTask() {
  const onClose = vi.fn()
  const onUpdate = vi.fn()
  render(<TaskDetailModal task={row()} agents={[]} projects={[]} onClose={onClose}
    onUpdate={onUpdate} onEdit={vi.fn()} onDelete={vi.fn()} />)
  return { onClose, onUpdate }
}

it('requeues once from the failed modal and resets the stored failure', async () => {
  const { onClose, onUpdate } = showTask()
  const button = screen.getByText('retryTask')
  fireEvent.click(button)
  fireEvent.click(button)
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  expect(onUpdate).toHaveBeenCalledTimes(1)
  expect(row()).toMatchObject({ status: 'assigned', dispatch_attempts: 0, error_message: null })
  expect((await put({ retry: true })).status).toBe(409)
  expect(broadcast).toHaveBeenCalledTimes(1)
})

it('shows a stale retry rejection and retains a newer hold', async () => {
  const { onClose } = showTask()
  db.exec("UPDATE tasks SET status = 'awaiting_owner', error_message = 'Need access'")
  fireEvent.click(screen.getByText('retryTask'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/changed/i)
  expect(onClose).not.toHaveBeenCalled()
  expect(row()).toMatchObject({ status: 'awaiting_owner', dispatch_attempts: 5, error_message: 'Need access' })
  expect(broadcast).not.toHaveBeenCalled()
})

it('shows the worker reason without a retry action', async () => {
  expect((await put({ status: 'awaiting_owner', error_message: 'Need access' })).status).toBe(200)
  showTask()
  expect(await screen.findByText('Need access')).toBeVisible()
  expect(screen.queryByText('retryTask')).toBeNull()
})

it('keeps counters server-owned and enforces approval and workspace scope', async () => {
  await put({ dispatch_attempts: 0 })
  expect(row().dispatch_attempts).toBe(5)
  expect((await put({ status: 'done' })).status).toBe(403)
  db.exec('UPDATE tasks SET workspace_id = 2')
  expect((await put({ retry: true })).status).toBe(404)
  expect(row().status).toBe('failed')
})

function review(status: 'approved' | 'rejected') {
  return POST(new NextRequest('http://localhost/api/quality-review', {
    method: 'POST', body: JSON.stringify({ taskId: 1, reviewer: 'aegis', status, notes: 'Checked' }),
  }))
}

it('persists manual approval time and preserves it on repeat approval', async () => {
  db.exec("UPDATE tasks SET status = 'review'")
  expect((await review('approved')).status).toBe(200)
  const snapshot = db.serialize()
  db.close()
  db = new Database(snapshot)
  expect(row()).toMatchObject({ status: 'done', completed_at: row().updated_at })
  db.exec('UPDATE tasks SET completed_at = 123')
  expect((await review('approved')).status).toBe(200)
  expect(row()).toMatchObject({ completed_at: 123 })
})

it('leaves rejection untimestamped and does not backfill old done tasks', async () => {
  db.exec("UPDATE tasks SET status = 'review'")
  expect((await review('rejected')).status).toBe(200)
  expect(row()).toMatchObject({ status: 'in_progress', completed_at: null })
  db.exec("UPDATE tasks SET status = 'done'")
  expect((await review('approved')).status).toBe(200)
  expect(row()).toMatchObject({ completed_at: null })
})

it('keeps an explicit hold until an operator resumes review', async () => {
  expect((await put({ status: 'awaiting_owner', error_message: 'Need access' })).status).toBe(200)
  expect((await review('rejected')).status).toBe(409)
  expect((await review('approved')).status).toBe(409)
  expect(row()).toMatchObject({ status: 'awaiting_owner', completed_at: null, error_message: 'Need access' })
  expect(db.prepare('SELECT * FROM quality_reviews').all()).toEqual([])
  expect((await put({ status: 'review' })).status).toBe(200)
  expect((await review('approved')).status).toBe(200)
  expect(row().status).toBe('done')
})

it.each(['individual', 'bulk'])('allows worker parking but reserves %s resume for operators', async (path) => {
  agentName = 'worker'
  expect((await put({ status: 'awaiting_owner', error_message: 'Need access' })).status).toBe(200)
  const resume = () => path === 'individual' ? put({ status: 'assigned' }) :
    bulkPut(new NextRequest('http://localhost/api/tasks', {
      method: 'PUT', body: JSON.stringify({ tasks: [{ id: 1, status: 'assigned' }] }),
    }))
  expect((await resume()).status).toBe(403)
  expect(row().status).toBe('awaiting_owner')
  agentName = undefined
  expect((await resume()).status).toBe(200)
  expect(row().status).toBe('assigned')
})

const decision = { id: '98cb2187-c63f-47ff-9807-1017ad215513', status: 'failed', updated_at: 1, claim: null, assigned_to: 'worker' }

it('accepts one simultaneous retry and replays its receipt without touching a later failure', async () => {
  const request = { retry: true, decision }
  const responses = await Promise.all([put(request), put({ retry: true, decision: { ...decision, id: crypto.randomUUID() } })])
  expect(responses.map(r => r.status)).toEqual([200, 409])
  const first = await responses[0].json()
  expect(first.receipt).toMatchObject({ actor: 'operator', decided_at: expect.any(Number) })
  db.exec("UPDATE tasks SET status = 'failed', error_message = 'Later', updated_at = 55")
  const replay = await put(request)
  expect(await replay.json()).toMatchObject({ replayed: true, receipt: first.receipt })
  expect(row()).toMatchObject({ status: 'failed', error_message: 'Later', updated_at: 55 })
  expect(broadcast).toHaveBeenCalledTimes(1)
})

it('recovers a lost retry response without another transition', async () => {
  let calls = 0
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({})
    const result = await put(JSON.parse(String(init.body)))
    if (++calls === 1) throw new Error('lost response')
    return result
  })
  const { onClose } = showTask()
  fireEvent.click(screen.getByText('retryTask'))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(calls).toBe(2)
  expect(broadcast).toHaveBeenCalledOnce()
})

it('records the authenticated decision once and gives stale answers no effects', async () => {
  db.exec("UPDATE tasks SET status = 'review'")
  const submit = (status: string, id = decision.id) => POST(new NextRequest('http://localhost/api/quality-review', {
    method: 'POST', body: JSON.stringify({ taskId: 1, reviewer: 'aegis', status, notes: 'Checked',
      decision: { ...decision, id, status: 'review' } }),
  }))
  const first = await (await submit('approved')).json()
  expect(first.receipt).toMatchObject({ actor: 'operator', decided_at: expect.any(Number) })
  expect(first.receipt.decided_at).toBe(row().updated_at)
  const snapshot = db.serialize()
  db.close()
  db = new Database(snapshot)
  expect(await (await submit('approved')).json()).toMatchObject({ replayed: true, id: first.id, receipt: first.receipt })
  expect((await submit('rejected')).status).toBe(409)
  expect((await submit('rejected', crypto.randomUUID())).status).toBe(409)
  expect(row().status).toBe('done')
  expect(db.prepare('SELECT * FROM quality_reviews').all()).toHaveLength(1)
  expect(db.prepare('SELECT actor, actor_id FROM audit_log').all()).toEqual([{ actor: 'operator', actor_id: 17 }])
  expect(broadcast).toHaveBeenCalledOnce()
})

it('allows exactly one provider launch from two simultaneous retry submissions and scheduler ticks', async () => {
  const { dispatchAssignedTasks } = await vi.importActual<typeof import('../task-dispatch')>('../task-dispatch')
  db.exec(`
    ALTER TABLE tasks ADD COLUMN project_ticket_no INTEGER;
    ALTER TABLE tasks ADD COLUMN description TEXT;
    ALTER TABLE tasks ADD COLUMN estimated_hours INTEGER;
    CREATE TABLE workspaces (id, isolation);
    INSERT INTO workspaces VALUES (1, 'shared');
    CREATE TABLE agents (id, name, workspace_id, config, runtime_type);
    INSERT INTO agents VALUES (1, 'worker', 1, '{}', 'openclaw');
    CREATE TABLE gateways (status);
    INSERT INTO gateways VALUES ('online');
    CREATE TABLE comments (task_id, author, content, created_at, workspace_id);
  `)
  gateway.mockResolvedValue({ status: 'accepted', runId: 'only-run' })
  const results = await Promise.all([put({ retry: true }), put({ retry: true })])
  expect(results.map(r => r.status)).toEqual([200, 409])
  await Promise.all([dispatchAssignedTasks(), dispatchAssignedTasks()])
  expect(gateway).toHaveBeenCalledOnce()
  expect(row().status).toBe('in_progress')
  expect(JSON.parse(row().metadata)).toMatchObject({ dispatch_run_id: 'only-run' })
})

it('rejects stale answers after a same-second review round trip', async () => {
  db.exec("UPDATE tasks SET status = 'review', updated_at = unixepoch()")
  const snapshot = { ...decision, status: 'review', updated_at: row().updated_at }
  const submit = (status: string) => POST(new NextRequest('http://localhost/api/quality-review', {
    method: 'POST', body: JSON.stringify({ taskId: 1, status, notes: 'Checked',
      decision: { ...snapshot, id: crypto.randomUUID() } }),
  }))
  expect((await submit('rejected')).status).toBe(200)
  expect((await put({ status: 'review' })).status).toBe(200)
  db.prepare('UPDATE tasks SET updated_at = ?').run(snapshot.updated_at)
  broadcast.mockClear()
  expect((await submit('approved')).status).toBe(409)
  expect(row().status).toBe('review')
  expect(db.prepare('SELECT * FROM quality_reviews').all()).toHaveLength(1)
  expect(broadcast).not.toHaveBeenCalled()
})

it('allows retry on HTTP deployments without randomUUID', async () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
  const { onClose } = showTask()
  fireEvent.click(screen.getByText('retryTask'))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
})

it('records distinct legacy reviews instead of silently replaying a different decision', async () => {
  expect((await review('approved')).status).toBe(200)
  const result = await POST(new NextRequest('http://localhost/api/quality-review', {
    method: 'POST', body: JSON.stringify({ taskId: 1, reviewer: 'second', status: 'approved', notes: 'Second check' }),
  }))
  expect(result.status).toBe(200)
  expect(db.prepare('SELECT reviewer FROM quality_reviews ORDER BY id').all()).toEqual([{ reviewer: 'aegis' }, { reviewer: 'second' }])
})
