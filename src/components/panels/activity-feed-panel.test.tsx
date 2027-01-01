import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ActivityFeedPanel } from './activity-feed-panel'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/store', () => ({
  useMissionControl: (select = (state: unknown) => state) => select({
    agents: [{ name: 'Ada', status: 'idle' }],
    connection: { isConnected: false, sseConnected: false },
  }),
}))
vi.mock('@/lib/api-client', () => ({ apiFetch: async () => ({ sessions: [] }) }))

function event(id: number, type: string, data: object = {}) {
  return {
    id, type, data, actor: 'Ada', entity_type: 'task', entity_id: 17,
    entity: { type: 'task', title: 'Release notes', status: 'done' },
    created_at: Math.floor(Date.now() / 1000) - 300, description: `Event ${id}`,
  }
}

function feed(activities: ReturnType<typeof event>[], total = activities.length) {
  return Response.json({ activities, total })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('uses event evidence independently of the current task status', async () => {
  const request = vi.fn().mockResolvedValue(feed([
    event(1, 'task_assigned'),
    event(2, 'task_dispatched'),
    event(3, 'task_agent_completed'),
    event(4, 'quality_review', { status: 'approved' }),
    event(5, 'aegis_review', { verdict: 'rejected' }),
    event(6, 'task_updated', { oldValues: { status: 'review' }, newValues: { status: 'done' } }),
    event(7, 'task_updated'),
    event(8, 'task_dispatch_failed'),
  ]))
  vi.stubGlobal('fetch', request)
  render(<ActivityFeedPanel />)
  const rows = await screen.findAllByRole('listitem')
  expect(request).toHaveBeenCalledTimes(1)
  const labels = ['Assigned', 'Dispatch requested', 'Agent finished · awaiting review', 'Review approved',
    'Review rejected', 'Status changed to done', 'task updated', 'Dispatch failed']
  expect(rows).toHaveLength(labels.length)
  rows.forEach((row, i) => {
    expect(within(row).getByText(labels[i])).toBeVisible()
    expect(row).toHaveTextContent('task #17 · Release notes')
    expect(row).toHaveTextContent('Ada')
    expect(row.querySelector('time')).toHaveAttribute('datetime')
  })
  expect(rows[6]).not.toHaveTextContent('done')
})

it('keeps focus and open details across incremental updates and ages paused events locally', async () => {
  vi.useFakeTimers()
  const original = event(1, 'quality_review', { status: 'approved' })
  const request = vi.fn().mockResolvedValueOnce(feed([original]))
    .mockResolvedValueOnce(feed([event(2, 'task_assigned'), original]))
  vi.stubGlobal('fetch', request)
  await act(async () => { render(<ActivityFeedPanel />) })
  const summary = screen.getByText('showDetails')
  summary.focus()
  fireEvent.click(summary)
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][0]).toContain('&since=')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(summary).toHaveFocus()
  expect(summary.parentElement).toHaveAttribute('open')
  fireEvent.click(screen.getByText('live'))
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(request).toHaveBeenCalledTimes(2)
  expect(screen.getAllByText(/6m ago/)).toHaveLength(2)
})

it('resets pagination, keeps filter options and ignores late responses from another scope', async () => {
  let finish!: (response: Response) => void
  const late = new Promise<Response>((resolve) => { finish = resolve })
  const request = vi.fn().mockResolvedValueOnce(feed([event(1, 'task_assigned'), event(2, 'task_updated')]))
    .mockResolvedValueOnce(feed([event(3, 'task_updated')], 80))
    .mockReturnValueOnce(late)
    .mockResolvedValueOnce(feed([]))
  vi.stubGlobal('fetch', request)
  render(<ActivityFeedPanel />)
  await screen.findByText('Event 1')
  const [actor, type] = screen.getAllByRole('combobox')
  fireEvent.change(actor, { target: { value: 'Ada' } })
  const older = await screen.findByText('older')
  older.focus()
  fireEvent.click(older)
  expect(older).toHaveFocus()
  expect(request.mock.calls[2][0]).toContain('offset=50')
  type.focus()
  fireEvent.change(type, { target: { value: 'task_assigned' } })
  await screen.findByText('noActivities')
  await act(async () => { finish(feed([event(4, 'task_updated')])) })
  expect(request.mock.calls[2][1].signal.aborted).toBe(true)
  expect(request.mock.calls[3][0]).toContain('actor=Ada&offset=0&type=task_assigned')
  expect(type).toHaveFocus()
  expect(type).toHaveValue('task_assigned')
  expect(within(type).getByText('task updated')).toBeVisible()
  expect(screen.queryByText('Event 4')).toBeNull()
})

it('never claims an initial refresh or empty result on failure and supports retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(feed([])))
  render(<ActivityFeedPanel />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch activities')
  expect(screen.queryByText('lastUpdated')).toBeNull()
  expect(screen.queryByText('noActivities')).toBeNull()
  fireEvent.click(screen.getByText('refresh'))
  expect(await screen.findByText('lastUpdated')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})
