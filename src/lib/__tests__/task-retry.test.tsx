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
const broadcast = vi.fn()
vi.mock('@/lib/db', () => ({
  getDatabase: () => db,
  db_helpers: { createNotification: vi.fn(), logActivity: vi.fn() },
}))
vi.mock('@/lib/auth', () => ({ requireRole: () => ({ user: { username: 'operator', agent_name: agentName, workspace_id: 1, role: 'operator' } }) }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast: (...args: unknown[]) => broadcast(...args) } }))
vi.mock('@/lib/mentions', () => ({ resolveMentionRecipients: () => ({ recipients: [], unresolved: [] }) }))
vi.mock('@/lib/rate-limit', () => ({ mutationLimiter: () => null }))
vi.mock('@/lib/task-dispatch', () => ({}))
vi.mock('@/lib/github-sync-engine', () => ({ syncTaskOutbound: vi.fn() }))
vi.mock('@/lib/gnap-sync', () => ({}))
vi.mock('@/lib/config', () => ({ config: {} }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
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
    CREATE TABLE quality_reviews (task_id, workspace_id, reviewer, status, notes, created_at);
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
  expect(await screen.findByRole('alert')).toHaveTextContent(/failed/i)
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
