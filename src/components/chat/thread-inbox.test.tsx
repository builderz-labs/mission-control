import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThreadInbox } from './thread-inbox'
import { apiFetch } from '@/lib/api-client'

vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn() }))
const page = {
  threads: [
    { id: 1, roster: '[1]', unread: 0 },
    { id: 2, roster: '[2]', unread: 0 },
  ],
  rows: [],
  cursor: 0,
  more: false,
  destinations: { a1: 'atlas', a2: null },
}
const agents = [
  { id: 1, name: 'Atlas' },
  { id: 2, name: 'Mira' },
]
const requests: Record<string, unknown>[] = []
let resolveFirst: (data: unknown) => void
let late = false
beforeEach(() => {
  requests.length = 0
  late = false
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (options?.body) {
      requests.push(JSON.parse(String(options.body)))
      return { ok: true }
    }
    if (late && url.includes('thread=1'))
      return new Promise((resolve) => {
        resolveFirst = resolve
      })
    return page
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it('stages and cancels forwarding for the next send without duplicating a turn', async () => {
  render(<ThreadInbox sessions={() => {}} />)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  const toggle = await screen.findByRole('checkbox')
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  expect(screen.getByText(/Next send/)).toHaveTextContent('atlas')
  fireEvent.click(toggle)
  expect(screen.getByText(/Inbox only/)).toBeVisible()
  const message = screen.getByRole('textbox')
  fireEvent.change(message, { target: { value: 'synthetic' } })
  fireEvent.keyDown(message, { key: 'Enter' })
  fireEvent.keyDown(message, { key: 'Enter' })
  await waitFor(() => expect(message).toHaveValue(''))
  expect(requests).toMatchObject([{ recipient: 'a1', gateway: false, body: 'synthetic' }])
})
it('ignores a stale response after changing conversations and disables an unavailable route', async () => {
  late = true
  render(<ThreadInbox sessions={() => {}} />)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  fireEvent.click(screen.getAllByRole('button', { name: /Mira/ })[0])
  await act(async () =>
    resolveFirst({ ...page, rows: [{ id: 3, body: 'old', sender: 'u1', recipient: 'a1', state: 'saved' }] }),
  )
  expect(screen.queryByText('old')).toBeNull()
  expect(screen.getByRole('checkbox')).toBeDisabled()
  expect(requests).toHaveLength(0)
})
