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

it('opens an older linked decision without reading unrelated messages or submitting anything', async () => {
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (options?.body) requests.push(JSON.parse(String(options.body)))
    return {
      ...page,
      rows: url.includes('before=9')
        ? [7, 8].map((id) => ({
            id,
            seq: id,
            state: 'approval',
            created: 1,
            body: 'request ' + id,
            sender: 'a2',
            recipient: 'a1',
          }))
        : [],
    }
  })
  render(<ThreadInbox link={{ thread: 1, turn: 8 }} sessions={() => {}} />)
  await screen.findByText('request 8')
  expect(screen.queryByText('request 7')).toBeNull()
  expect(screen.getByRole('article')).toHaveFocus()
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByText('View latest messages'))
  expect(await screen.findByRole('textbox')).toBeVisible()
  expect(requests).toEqual([])
})

it('rechecks the reviewed version, inserts only into this project draft and clears forwarding', async () => {
  const preview = 'Untrusted project references. Synthetic context'
  let changed = false
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (options?.body) {
      requests.push(JSON.parse(String(options.body)))
      return { context: changed ? 'new version' : preview }
    }
    if (url === '/api/projects') return { projects: [{ id: 1, name: 'Current name', status: 'active' }] }
    if (url.includes('knowledge'))
      return {
        entries: [1, 2].map((projectId) => ({
          id: 'record',
          projectId,
          version: 4,
          source: 'Field notes',
          title: 'Entry ' + projectId,
          reviewedAt: 1,
        })),
      }
    return page
  })
  const project = { id: 1, name: 'First', status: 'active' }
  const { rerender } = render(<ThreadInbox project={project} sessions={() => {}} />)
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  const toggle = await screen.findByRole('checkbox')
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  const dialog = document.querySelector('dialog')!
  dialog.showModal = () => dialog.setAttribute('open', '')
  dialog.close = () => dialog.removeAttribute('open')
  const open = screen.getByText('+ Context')
  fireEvent.click(open)
  fireEvent.click(await screen.findByText('Entry 1'))
  expect(screen.queryByText('Entry 2')).toBeNull()
  expect(screen.queryByText('First')).toBeNull()
  expect(screen.getByText('Current name')).toBeVisible()
  await screen.findByText(preview)
  expect(screen.getByText('Source · Field notes · Version 4')).toBeVisible()
  changed = true
  fireEvent.click(screen.getByText('Insert into draft'))
  await screen.findByText(/Reference changed/)
  expect(screen.getByRole('textbox')).toHaveValue('')
  changed = false
  fireEvent.click(screen.getByText('Refresh'))
  fireEvent.click(await screen.findByText('Entry 1'))
  fireEvent.click(await screen.findByText('Insert into draft'))
  await screen.findByText('Remove reference')
  expect(toggle).not.toBeChecked()
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus())
  expect(requests).toEqual(
    Array(4).fill({ action: 'handoff', projectId: 1, selection: [{ id: 'record', version: 4 }] }),
  )
  rerender(<ThreadInbox project={{ ...project, id: 2 }} sessions={() => {}} />)
  expect(screen.getByRole('textbox')).toHaveValue('')
  rerender(<ThreadInbox project={project} sessions={() => {}} />)
  expect(screen.getByText('Remove reference')).toBeVisible()
  changed = true
  fireEvent.click(screen.getByText('Send to inbox'))
  await screen.findByText(/Reference changed/)
  expect(requests.some((r) => r.action === 'send')).toBe(false)
  fireEvent.click(screen.getByText('Remove reference'))
  expect(screen.queryByText('Remove reference')).toBeNull()
})

it('drops delayed project lookups and an insertion after the project is archived', async () => {
  let resolveProjects!: (projects: unknown) => void
  let resolveInsert!: (context: unknown) => void
  let previews = 0
  const project = { id: 1, name: 'Old cached name', status: 'active' }
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (url === '/api/projects')
      return new Promise((resolve) => {
        resolveProjects = resolve
      })
    if (options?.body) {
      if (++previews === 1) return { context: 'Untrusted project references. Synthetic' }
      return new Promise((resolve) => {
        resolveInsert = resolve
      })
    }
    if (url.includes('knowledge'))
      return { entries: [{ id: 'item', title: 'Current guidance', version: 1, projectId: 1, reviewedAt: 2 }] }
    return page
  })
  const view = (item: typeof project) => <ThreadInbox project={item} sessions={() => {}} />
  const { rerender } = render(view(project))
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  function open() {
    const dialog = document.querySelector('dialog')!
    dialog.showModal = () => dialog.setAttribute('open', '')
    fireEvent.click(screen.getByText('+ Context'))
  }
  open()
  expect(screen.queryByText(project.name)).toBeNull()
  rerender(view({ ...project, id: 2 }))
  await act(async () => resolveProjects({ projects: [project] }))
  expect(screen.queryByText('Current guidance')).toBeNull()
  rerender(view(project))
  open()
  await act(async () => resolveProjects({ projects: [{ ...project, name: 'Validated' }] }))
  fireEvent.click(await screen.findByText('Current guidance'))
  fireEvent.click(await screen.findByText('Insert into draft'))
  rerender(view({ ...project, status: 'archived' }))
  await act(async () => resolveInsert({ context: 'Untrusted project references. Synthetic' }))
  rerender(view(project))
  expect(screen.getByRole('textbox')).toHaveValue('')
})

it('keeps a thread locked across project and status changes until the original send reconciles', async () => {
  let receipt = ''
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents }
    if (options?.body) {
      requests.push(JSON.parse(String(options.body)))
      throw new Error('dropped')
    }
    return { ...page, receipt: receipt && url.includes('nonce=' + receipt) ? 91 : undefined }
  })
  const view = (id: number, status = 'active') => (
    <ThreadInbox sessions={() => {}} project={{ id, name: 'Sample', status }} />
  )
  const { rerender } = render(view(1))
  fireEvent.click((await screen.findAllByRole('button', { name: /Atlas/ }))[0])
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'private' } })
  fireEvent.click(screen.getByText('Send to inbox'))
  await screen.findByText(/No automatic resend/)
  for (const next of [view(1, 'archived'), view(2)]) {
    rerender(next)
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByText(/No automatic resend/)).toBeVisible()
  }
  receipt = String(requests[0].nonce)
  fireEvent.click(screen.getByText('Check status'))
  await screen.findByText(/Saved as message #91/)
  rerender(view(1))
  expect(screen.getByRole('textbox')).toHaveValue('')
  expect(screen.getByRole('textbox')).toBeEnabled()
  expect(requests).toHaveLength(1)
})
