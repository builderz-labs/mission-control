import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ActivityFeedPanel } from './activity-feed-panel'

const navigation = vi.hoisted(() => ({ search: '' }))
const apiFetch = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}))
vi.mock('@/lib/api-client', () => ({ apiFetch }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/store', () => ({
  useMissionControl: () => ({ agents: [], connection: {} }),
}))

function replay(kind: 'task' | 'mission' = 'mission') {
  return {
    kind, id: 8, title: 'Launch plan', holds: [], hasMore: false,
    entries: kind === 'mission' ? [{
      source: 'membership', id: '1', taskId: 23, at: null, actor: null,
      decision: 'Task added to step 1', route: null, changes: [], costUsd: null, uncertainty: null,
    }] : [],
  }
}

beforeEach(() => {
  navigation.search = ''
  apiFetch.mockReset()
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
  }
  window.history.replaceState(null, '', '/activity')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('opens a deep link without requesting the activity feed or sessions', async () => {
  navigation.search = '?mission=8&keep=visible'
  const feedRequest = vi.fn()
  vi.stubGlobal('fetch', feedRequest)
  apiFetch.mockResolvedValue(replay())

  render(<ActivityFeedPanel />)

  expect(await screen.findByText('Mission #8 · Launch plan')).toBeVisible()
  expect(feedRequest).not.toHaveBeenCalled()
  expect(apiFetch).toHaveBeenCalledTimes(1)
  expect(apiFetch.mock.calls[0][0]).toBe('/api/activities/replay?mission=8&offset=0')
})

it('navigates from a mission receipt to its task and preserves unrelated query params', async () => {
  navigation.search = '?mission=8&keep=visible'
  window.history.replaceState(null, '', '/activity?mission=8&keep=visible')
  apiFetch.mockResolvedValue(replay())
  render(<ActivityFeedPanel />)

  fireEvent.click(await screen.findByRole('button', { name: 'Task #23' }))

  const url = new URL(window.location.href)
  expect(url.searchParams.get('task')).toBe('23')
  expect(url.searchParams.has('mission')).toBe(false)
  expect(url.searchParams.get('keep')).toBe('visible')
  expect(window.history.state).toBeNull()
})

it('rejects invalid replay identifiers without making requests', () => {
  navigation.search = '?task=0&keep=visible'
  const feedRequest = vi.fn()
  vi.stubGlobal('fetch', feedRequest)

  render(<ActivityFeedPanel />)

  expect(screen.getByRole('alert')).toHaveTextContent('Choose one positive task or mission ID.')
  expect(feedRequest).not.toHaveBeenCalled()
  expect(apiFetch).not.toHaveBeenCalled()
})

it('labels replay as read only and clears replay params on close while keeping other params', async () => {
  navigation.search = '?task=8&keep=visible'
  window.history.replaceState(null, '', '/activity?task=8&keep=visible')
  apiFetch.mockResolvedValue(replay('task'))
  render(<ActivityFeedPanel />)

  expect(await screen.findByText(/Read only · Oldest first/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))

  const url = new URL(window.location.href)
  expect(url.searchParams.has('task')).toBe(false)
  expect(url.searchParams.has('mission')).toBe(false)
  expect(url.searchParams.get('keep')).toBe('visible')
})

it('shows replay errors and retries the same read request', async () => {
  navigation.search = '?task=8'
  apiFetch.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(replay('task'))
  render(<ActivityFeedPanel />)

  expect(await screen.findByRole('alert')).toHaveTextContent('Replay unavailable for this account or item.')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })

  expect(await screen.findByText('Task #8 · Launch plan')).toBeVisible()
  expect(apiFetch).toHaveBeenCalledTimes(2)
  expect(apiFetch.mock.calls[0][0]).toBe(apiFetch.mock.calls[1][0])
})

it('moves focus to the persistent replay heading across page boundaries', async () => {
  navigation.search = '?task=8'
  const first = { ...replay('task'), hasMore: true }
  apiFetch.mockResolvedValueOnce(first).mockResolvedValueOnce(replay('task')).mockResolvedValueOnce(first)
  render(<ActivityFeedPanel />)
  const heading = screen.getByText('Activity replay')
  const later = await screen.findByText('Later')
  later.focus()
  fireEvent.click(later)
  expect(heading).toHaveFocus()
  await screen.findByText('Task #8 · Launch plan')
  expect(heading).toHaveFocus()
  expect(apiFetch.mock.calls[1][0]).toBe('/api/activities/replay?task=8&offset=100')
  const earlier = screen.getByText('Earlier')
  earlier.focus()
  fireEvent.click(earlier)
  await screen.findByText('Task #8 · Launch plan')
  expect(heading).toHaveFocus()
  expect(apiFetch.mock.calls[2][0]).toBe('/api/activities/replay?task=8&offset=0')
})
