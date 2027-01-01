import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BriefingBarWidget } from './widgets/briefing-bar-widget'
import type { DashboardData } from './widget-primitives'
import { Dashboard } from './dashboard'

const { read, state } = vi.hoisted(() => ({
  read: vi.fn(),
  state: {
    currentUser: { id: 1, workspace_id: 7, role: 'viewer' },
    activeProject: { id: 4 }, connection: {}, sessions: [], agents: [], tasks: [], logs: [],
  },
}))
vi.mock('next/link', () => ({
  default: ({ href, children, onNavigate, ...props }: { href: string; children: React.ReactNode; onNavigate: () => void; 'data-task': number }) => (
    <a href={String(href)} data-task={props['data-task']}
      onClick={event => {
        event.preventDefault()
        onNavigate()
      }}>{children}</a>
  ),
}))
vi.mock('@/store', () => ({ useMissionControl: () => state }))
vi.mock('@/lib/api-client', () => ({ apiFetch: read }))
vi.mock('@/lib/navigation', () => ({ useNavigateToPanel: () => vi.fn() }))
vi.mock('@/lib/use-smart-poll', () => ({ useSmartPoll: vi.fn() }))
vi.mock('./widget-grid', () => ({ WidgetGrid: () => null }))
vi.mock('./widgets/onboarding-checklist-widget', () => ({ OnboardingChecklistWidget: () => null }))
vi.mock('./empty-state-launchpad', () => ({ EmptyStateLaunchpad: () => null }))

afterEach(() => {
  cleanup()
  read.mockReset()
  state.currentUser.workspace_id = 7
  state.activeProject.id = 4
})

function load() {
  fireEvent.click(screen.getByRole('button', { name: /Load board tasks|Refresh|Retry/ }))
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
  expect(screen.queryByText(/No explicit/)).toBeNull()
  load()
  await screen.findByText(/Assignee unknown · Update time unknown/)
  expect(screen.getByRole('status')).toHaveTextContent('1 of 80')
  load()
  await screen.findByText(/Stale data/)
  load()
  await screen.findByText(/No explicit/)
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

it('uses zero when workspace counts omit in-progress tasks despite a populated local list', () => {
  const data = {
    isLocal: true, activeSessions: 1, runningTasks: 9, reviewCount: 1, sessions: [],
    dbStats: { tasks: { byStatus: { review: 1 } }, agents: { total: 1 } },
  } as unknown as DashboardData
  const { container } = render(<BriefingBarWidget data={data} />)
  expect(container).toHaveTextContent('Workspace · 0 in progress · 1 in review')
})
