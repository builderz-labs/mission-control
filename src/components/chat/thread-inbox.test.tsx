import { DraftBook } from './chat-drafts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThreadInbox } from './thread-inbox'
import { apiFetch } from '@/lib/api-client'

vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }))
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
  const toggle = await screen.findByRole('checkbox', { name: 'Forward to OpenClaw' })
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  expect(toggle).toHaveAccessibleName('Forward to OpenClaw')
  expect(screen.getByText(/Next message/)).toHaveTextContent('Atlas via OpenClaw (atlas)')
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(toggle).toHaveAccessibleName('Forward to OpenClaw')
  expect(screen.getByText(/Local inbox only/)).toBeVisible()
  const message = screen.getByRole('textbox')
  fireEvent.change(message, { target: { value: 'synthetic' } })
  fireEvent.keyDown(message, { key: 'Enter' })
  fireEvent.keyDown(message, { key: 'Enter' })
  await waitFor(() => expect(message).toHaveValue(''))
  expect(requests).toMatchObject([{ recipient: 'a1', gateway: false, body: 'synthetic' }])
  expect(requests[0]).not.toHaveProperty('destination')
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

it('requires a new opt-in after changing recipients, independent of an open handoff', async () => {
  const group = {
    ...page,
    cursor: 4,
    threads: [{ id: 3, roster: '[1,2]', unread: 0 }],
    destinations: { a1: 'atlas', a2: 'mira' },
    rows: [{ id: 4, sender: 'a2', recipient: 'a1', state: 'approval', body: 'Review this', created: 1 }],
  }
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (options?.body) {
      requests.push(JSON.parse(String(options.body)))
      return { ok: true }
    }
    return group
  })
  render(<ThreadInbox sessions={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: /Atlas, Mira/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Approve handoff' }))
  const recipient = screen.getByRole('combobox')
  const toggle = screen.getByRole('checkbox', { name: 'Forward to OpenClaw' })
  fireEvent.change(recipient, { target: { value: 'a1' } })
  fireEvent.click(toggle)
  fireEvent.change(recipient, { target: { value: 'a2' } })
  expect(toggle).not.toBeChecked()
  expect(screen.getByText(/Next message/)).toHaveTextContent('Mira · Local inbox only')
  fireEvent.click(toggle)
  expect(screen.getByText(/Handoff to Atlas/)).toBeVisible()
  expect(screen.getByText(/Next message/)).toHaveTextContent('Mira via OpenClaw (mira)')
  fireEvent.change(recipient, { target: { value: 'a1' } })
  expect(toggle).not.toBeChecked()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'local' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send to inbox' }))
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''))
  const actions = requests.filter((request) => request.action !== 'read')
  expect(actions).toMatchObject([{ action: 'send', recipient: 'a1', gateway: false }])
  expect(actions[0]).not.toHaveProperty('destination')
})

it('sends once to the opted-in destination and resets the next message to local', async () => {
  render(<ThreadInbox sessions={() => {}} />)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  const toggle = await screen.findByRole('checkbox', { name: 'Forward to OpenClaw' })
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'forward this' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send via OpenClaw' }))
  await waitFor(() => expect(toggle).not.toBeChecked())
  expect(requests).toMatchObject([{ action: 'send', recipient: 'a1', gateway: true, destination: 'atlas' }])
  expect(screen.getByText(/Local inbox only/)).toBeVisible()
})

it('pauses a staged send when the bound destination changes', async () => {
  vi.useFakeTimers()
  try {
    render(<ThreadInbox sessions={() => {}} />)
    await act(async () => vi.advanceTimersByTimeAsync(0))
    fireEvent.click(screen.getAllByRole('button', { name: /Atlas/ })[0])
    await act(async () => vi.advanceTimersByTimeAsync(0))
    const toggle = screen.getByRole('checkbox', { name: 'Forward to OpenClaw' })
    fireEvent.click(toggle)
    const message = screen.getByRole('textbox')
    fireEvent.change(message, { target: { value: 'stay here' } })
    vi.mocked(apiFetch).mockResolvedValueOnce({ ...page, destinations: { a1: 'changed' } })
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(screen.getByText(/Sending paused/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Send via OpenClaw' })).toBeDisabled()
    fireEvent.keyDown(message, { key: 'Enter' })
    expect(requests).toHaveLength(0)
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Send to inbox' })).toBeEnabled()
  } finally {
    vi.useRealTimers()
  }
})

it('restores exact text only in the original conversation and drops staged forwarding', async () => {
  render(<ThreadInbox sessions={() => {}} />)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  const toggle = await screen.findByRole('checkbox')
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  private draft\n' } })
  fireEvent.click(screen.getAllByRole('button', { name: /Mira/ })[0])
  expect(screen.getByRole('textbox')).toHaveValue('')
  fireEvent.click(screen.getAllByRole('button', { name: /Atlas/ })[0])
  expect(screen.getByRole('textbox')).toHaveValue('  private draft\n')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
})

it('reconciles an accepted send after a panel switch using only the original receipt', async () => {
  const book = new DraftBook()
  let receipt = ''
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (options?.body) {
      requests.push(JSON.parse(String(options.body)))
      throw new Error('dropped acknowledgement')
    }
    return { ...page, receipt: receipt && url.includes('nonce=' + receipt) ? 42 : undefined }
  })
  const panel = <ThreadInbox sessions={() => {}} book={book} />
  const first = render(panel)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep this' } })
  fireEvent.click(screen.getByText('Send to inbox'))
  await screen.findByText(/No automatic resend/)
  expect(screen.getByRole('textbox')).toHaveValue('keep this')
  first.unmount()
  receipt = String(requests[0].nonce)
  render(panel)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  await screen.findByText(/Saved as message #42/)
  expect(screen.getByRole('textbox')).toHaveValue('')
  expect(requests).toHaveLength(1)
})

it('mobile Back keeps text but discards a staged route', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private resize: (e: unknown[]) => void) {}
      observe() {
        this.resize([{ contentRect: { width: 320 } }])
      }
      disconnect() {}
    },
  )
  render(<ThreadInbox sessions={() => {}} />)
  const atlas = (await screen.findAllByRole('button', { name: /Atlas/ }))[0]
  fireEvent.click(atlas)
  const toggle = await screen.findByRole('checkbox')
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'stay' } })
  fireEvent.click(screen.getByText(/Back/))
  fireEvent.click(atlas)
  expect(screen.getByRole('textbox')).toHaveValue('stay')
  expect(toggle).not.toBeChecked()
})
