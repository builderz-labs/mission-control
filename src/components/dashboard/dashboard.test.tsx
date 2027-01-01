import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dashboard } from './dashboard'

const { read, state, poll, navigate } = vi.hoisted(() => ({
  read: vi.fn(),
  navigate: vi.fn(),
  poll: { run: async () => {} },
  state: {
    currentUser: { id: 1, workspace_id: 7, role: 'viewer' },
    dashboardMode: 'local', dashboardLayout: null as string[] | null, setSessions: vi.fn(),
    activeProject: { id: 4 }, connection: {}, sessions: [], agents: [], tasks: [], logs: [] as { id: string; level: string; timestamp: number; source: string; message: string }[],
  },
}))
vi.mock('next/link', () => ({
  default: ({ href, children, onNavigate, ...props }: { href: string; children: React.ReactNode; onNavigate: (event: React.MouseEvent) => void; 'data-decision': string; 'data-expires'?: number }) => (
    <a href={String(href)} data-decision={props['data-decision']} data-expires={props['data-expires']}
      onClick={event => {
        event.preventDefault()
        onNavigate(event)
      }}>{children}</a>
  ),
}))
vi.mock('@/store', () => ({ useMissionControl: () => state }))
vi.mock('@/lib/api-client', () => ({ apiFetch: read }))
vi.mock('@/lib/navigation', () => ({ useNavigateToPanel: () => navigate }))
vi.mock('@/lib/use-smart-poll', () => ({ useSmartPoll: (callback: typeof poll.run) => { poll.run = callback } }))
vi.mock('./widgets/onboarding-checklist-widget', () => ({ OnboardingChecklistWidget: () => null }))
vi.mock('./empty-state-launchpad', () => ({ EmptyStateLaunchpad: () => null }))

afterEach(() => {
  cleanup()
  read.mockReset()
  navigate.mockReset()
  state.dashboardLayout = null
  state.dashboardMode = 'local'
  state.logs = []
  vi.useRealTimers()
  state.currentUser.workspace_id = 7
  state.currentUser.role = 'viewer'
  state.activeProject.id = 4
})

function load() {
  fireEvent.click(screen.getByRole('button', { name: /Load inbox|Refresh|Retry/ }))
}

const hold = {
  id: 50, title: 'Release notes', status: 'awaiting_owner', assigned_to: 'Ada',
  workspace_id: 7, project_id: 4, project_name: 'Docs', updated_at: 1700000000,
}

it('opens the least recently updated explicit hold among 50 board tasks', async () => {
  const tasks = Array.from({ length: 49 }, (_, i) => ({
    ...hold, id: i + 1, updated_at: hold.updated_at + 1,
    status: i === 0 ? 'awaiting_owner' : 'in_progress',
  }))
  read.mockResolvedValue({ tasks: [...tasks, hold], total: 50 })
  render(<Dashboard />)
  expect(read).not.toHaveBeenCalled()
  load()
  const [first] = await screen.findAllByRole('link', { name: /Release notes/ })
  expect(first).toHaveAttribute('href', '/tasks?taskId=50')
  expect(first).toHaveTextContent('Docs')
  expect(first).toHaveTextContent('Ada')
  expect(read.mock.calls[0][0]).toBe('/api/tasks?project_id=4')
})

it('discards late results after a workspace switch and rejects a different project', async () => {
  const delayed = Promise.withResolvers<unknown>()
  read.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce({
    tasks: [{ ...hold, workspace_id: 8, id: 2 }], total: 1,
  }).mockResolvedValueOnce({ tasks: [{ ...hold, workspace_id: 8 }], total: 1 })
  const view = render(<Dashboard />)
  load()
  state.currentUser.workspace_id = 8
  view.rerender(<Dashboard />)
  load()
  expect(await screen.findByRole('link')).toHaveAttribute('href', '/tasks?taskId=2')
  await act(async () => delayed.resolve({ tasks: [hold], total: 1 }))
  expect(screen.getByRole('link')).toHaveAttribute('href', '/tasks?taskId=2')
  state.activeProject.id = 5
  view.rerender(<Dashboard />)
  expect(screen.queryByRole('link')).toBeNull()
  load()
  await screen.findByText(/updates unavailable/)
  expect(screen.queryByRole('link')).toBeNull()
})

it('distinguishes unavailable, partial, stale and empty pages without promoting a text match', async () => {
  read.mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ tasks: [{ ...hold, assigned_to: null, updated_at: null }], total: 80 })
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ tasks: [{ ...hold, title: 'Needs owner', status: 'assigned' }], total: 1 })
  render(<Dashboard />)
  load()
  await screen.findByText(/updates unavailable/)
  expect(screen.queryByText(/No decisions/)).toBeNull()
  load()
  await screen.findByText(/Assignee unknown · Update time unknown/)
  expect(screen.getByRole('status')).toHaveTextContent('1 of 80')
  load()
  await screen.findByText(/updates unavailable/)
  expect(screen.queryByRole('link')).toBeNull()
  load()
  await screen.findByText(/No decisions/)
  expect(screen.queryByRole('link')).toBeNull()
})

it('keeps focus on the same review when the page reorders', async () => {
  const review = { ...hold, id: 6, status: 'quality_review' }
  read.mockResolvedValueOnce({ tasks: [review, hold], total: 2 })
    .mockResolvedValueOnce({ tasks: [review], total: 1 })
  render(<Dashboard />)
  load()
  const link = await screen.findByRole('link', { name: /Quality review/ })
  link.focus()
  load()
  await screen.findByText(/0 awaiting owner/)
  expect(link).toHaveFocus()
})

it('restores the clicked ID once after remount without reading or retaining the title', async () => {
  read.mockResolvedValue({ tasks: [hold], total: 1 })
  const view = render(<Dashboard />)
  load()
  fireEvent.click(await screen.findByRole('link'))
  view.unmount()
  const back = render(<Dashboard />)
  expect(screen.getByRole('link', { name: /Reopen task #50/ })).toHaveFocus()
  expect(screen.queryByText(/Release notes/)).toBeNull()
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('link'))
  back.unmount()
  state.activeProject.id = 5
  render(<Dashboard />)
  expect(screen.queryByRole('link')).toBeNull()
})

it('separates workspace counts from the unloaded project and a loaded empty board', async () => {
  vi.useFakeTimers()
  read.mockImplementation(async (url: string) => url.includes('action=dashboard')
    ? { db: { tasks: { total: 3, byStatus: { review: 3 } }, agents: { total: 1 } } }
    : { tasks: [], total: 0 })
  render(<Dashboard />)
  await act(() => poll.run())
  expect(screen.getByRole('status')).toHaveTextContent('3 in review · 0 failed · 0 in progress')
  expect(screen.getByRole('status')).toHaveTextContent('Project #4 · Tasks not loaded')
  expect(read.mock.calls.some(([url]) => url.startsWith('/api/tasks'))).toBe(false)
  act(() => vi.advanceTimersByTime(75000))
  expect(screen.getByRole('status')).toHaveTextContent('Stale counts')
  vi.useRealTimers()
  load()
  await screen.findByText(/No tasks in this view/)
  expect(screen.getByRole('status')).not.toHaveTextContent('3 in review')
})

it('moves keyboard focus to the next task and preserves one route per destination', async () => {
  read.mockResolvedValue({ tasks: [hold], total: 1 })
  const view = render(<Dashboard />)
  screen.getByRole('button', { name: 'Load inbox' }).focus()
  load()
  expect(await screen.findByRole('link', { name: /Release notes/ })).toHaveFocus()
  for (const [label, panel] of [['Sessions', 'sessions'], ['View Logs', 'logs'], ['Memory', 'memory']]) {
    fireEvent.click(screen.getByRole('button', { name: label }))
    expect(navigate).toHaveBeenLastCalledWith(panel)
  }
  state.dashboardLayout = ['quick-actions']
  view.rerender(<Dashboard />)
  fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
  expect(navigate).toHaveBeenLastCalledWith('sessions')
})

it('keeps the first-agent action and moves error navigation to the briefing', async () => {
  state.dashboardMode = 'full'
  state.logs = [{ id: 'log', level: 'error', timestamp: Date.now(), source: 'test', message: 'Unavailable' }]
  read.mockImplementation(async (url: string) => url.includes('action=dashboard')
    ? { db: { tasks: { total: 0, byStatus: {} }, agents: { total: 0 } } }
    : { sessions: [] })
  render(<Dashboard />)
  await act(() => poll.run())
  for (const [label, panel] of [['Create first agent', 'spawn'], ['Agents', 'agents'], ['View 1 error in Logs', 'logs']]) {
    fireEvent.click(screen.getByRole('button', { name: label }))
    expect(navigate).toHaveBeenLastCalledWith(panel)
  }
})

it.each(['success', 'failure'])('ignores a late workspace status %s after a newer read', async outcome => {
  const delayed = Promise.withResolvers<unknown>()
  const snapshot = (count: number) => ({
    db: { tasks: { total: count, byStatus: { in_progress: count } }, agents: { total: 1 } },
  })
  let requests = 0
  read.mockImplementation(async (url: string) => {
    if (!url.includes('action=dashboard')) return { sessions: [] }
    if (++requests === 1) return delayed.promise
    if (requests === 2) return snapshot(4)
    throw new Error('Offline')
  })
  render(<Dashboard />)
  const earlier = poll.run()
  await act(() => poll.run())
  await act(async () => {
    if (outcome === 'success') delayed.resolve(snapshot(9))
    else delayed.reject(new Error('Offline'))
    await earlier
  })
  expect(screen.getByRole('status')).toHaveTextContent('4 in progress')
  await act(() => poll.run())
  expect(screen.getByRole('status')).toHaveTextContent('Workspace counts unavailable')
})

function operatorInbox() {
  state.currentUser.role = 'operator'
  const expires = Math.floor(Date.now() / 1000) + 10
  const responses: Record<string, unknown> = {
    '/api/tasks?project_id=4': {
      total: 4, tasks: [
        hold,
        { ...hold, id: 2, status: 'failed' },
        { ...hold, id: 3, status: 'assigned', tags: ['clarification'] },
        { ...hold, id: 4, status: 'done', tags: ['clarification'] },
      ],
    },
    '/api/chat/threads?decisions=1': {
      workspace_id: 7, more: true, decisions: [
        { thread: 9, turn: 8, state: 'approval', created: expires - 86400, expires },
        { thread: 9, turn: 7, state: 'approval', created: expires - 86420, expires: expires - 20 },
      ],
    },
    '/api/missions?decisions=1': {
      workspace_id: 7, canEdit: true, missions: [
        { id: 5, goal: 'Draft guide', status: 'draft', updated_at: expires - 30 },
        { id: 6, goal: 'Finished', status: 'completed', updated_at: expires - 40 },
      ],
    },
  }
  read.mockImplementation(async (url: string) => responses[url])
  return responses
}

it('links only scoped actionable records without loading gateway approvals or replaying writes', async () => {
  const sources = operatorInbox()
  render(<Dashboard />)
  load()
  const links = await screen.findAllByRole('link')
  expect(links.map(link => link.getAttribute('href'))).toEqual([
    '/chat?thread=9&turn=8', '/tasks?taskId=50', '/tasks?taskId=2', '/tasks?taskId=3', '/missions?mission=5',
  ])
  expect(links[0]).toHaveTextContent('Requested')
  expect(links[2]).toHaveTextContent('Inspect failure')
  expect(links[3]).toHaveTextContent('Clarification')
  expect(links[4]).toHaveTextContent('Review draft')
  expect(read.mock.calls.map(([url]) => url)).toEqual(Object.keys(sources))
  expect(read.mock.calls.every(([, options]) => !options.method && options.cache === 'no-store')).toBe(true)
})

it('rejects a foreign chat workspace and non-editable mission feed independently of board success', async () => {
  const sources = operatorInbox()
  Object.assign(sources['/api/chat/threads?decisions=1'] as object, { workspace_id: 8 })
  Object.assign(sources['/api/missions?decisions=1'] as object, { canEdit: false })
  render(<Dashboard />)
  load()
  await screen.findByText('Chat approvals unavailable.')
  expect(screen.getByText('Mission actions unavailable.')).toBeVisible()
  expect(screen.queryByText(/Thread #9|Draft guide/)).toBeNull()
  expect(screen.getAllByRole('link')).toHaveLength(3)
})

it('removes expired handoffs and returns focus to refresh at the expiry boundary', async () => {
  vi.useFakeTimers()
  operatorInbox()
  render(<Dashboard />)
  await act(async () => load())
  screen.getByRole('link', { name: /Review handoff/ }).focus()
  act(() => vi.advanceTimersByTime(10000))
  expect(screen.queryByRole('link', { name: /Review handoff/ })).toBeNull()
  expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus()
  expect(screen.getByRole('status')).toHaveTextContent('expired')
  act(() => vi.advanceTimersByTime(60000))
  expect(screen.getByRole('status')).toHaveTextContent('Stale data')
})

it.each([['Review handoff', 'turn #8'], ['Review draft', 'mission #5']])('restores focus to %s by ID', async (action, reference) => {
  operatorInbox()
  const view = render(<Dashboard />)
  load()
  fireEvent.click(await screen.findByRole('link', { name: new RegExp(action) }))
  view.unmount()
  render(<Dashboard />)
  expect(screen.getByRole('link', { name: new RegExp(reference) })).toHaveFocus()
  expect(screen.queryByText(/Draft guide/)).toBeNull()
  expect(read).toHaveBeenCalledTimes(3)
})

it('does not reoffer an expired approval on return or request operator feeds as a viewer', async () => {
  vi.useFakeTimers()
  operatorInbox()
  const view = render(<Dashboard />)
  await act(async () => load())
  fireEvent.click(screen.getByRole('link', { name: /Review handoff/ }))
  view.unmount()
  act(() => vi.advanceTimersByTime(11000))
  const back = render(<Dashboard />)
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByRole('button', { name: 'Load inbox' })).toHaveFocus()
  state.currentUser.role = 'viewer'
  back.rerender(<Dashboard />)
  read.mockClear()
  await act(async () => load())
  expect(read.mock.calls.map(([url]) => url)).toEqual(['/api/tasks?project_id=4'])
  expect(screen.queryByText(/Thread #9|Draft guide/)).toBeNull()
})
