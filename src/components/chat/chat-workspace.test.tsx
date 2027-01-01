import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ChatWorkspace } from './chat-workspace'
import { apiFetch } from '@/lib/api-client'
import { useMissionControl } from '@/store'

vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn() }))
const poll = vi.hoisted(() => vi.fn())
vi.mock('@/lib/use-smart-poll', () => ({ useSmartPoll: poll }))

vi.mock('@/components/terminal/terminal-view', () => ({ TerminalView: () => null }))
vi.mock('@/components/terminal/split-pane-layout', () => ({ SplitPaneLayout: () => null }))
vi.mock('./message-list', () => ({
  MessageList: () => (
    <div>
      {useMissionControl()
        .chatMessages.map((m) => m.content)
        .join(' ')}
    </div>
  ),
}))
afterEach(() => {
  cleanup()
  poll.mockClear()
  useMissionControl.setState(useMissionControl.getInitialState())
})

it('isolates late history, drafts, attachments and forwarding across legacy scopes', async () => {
  const user = { tenant_id: 1, workspace_id: 1, id: 1 } as NonNullable<
    ReturnType<typeof useMissionControl.getState>['currentUser']
  >
  useMissionControl.setState({ currentUser: user, activeConversation: 'agent_Atlas' })
  let finish!: (data: unknown) => void
  let first = true
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (url === '/api/agents') return { agents: [{ name: 'Atlas', session_key: 'bound' }] }
    if (first) {
      first = false
      return new Promise((resolve) => {
        finish = resolve
      })
    }
    return { messages: [{ conversation_id: 'agent_Mira', id: 2, content: 'Mira only' }], total: 1 }
  })
  const { container } = render(<ChatWorkspace />)
  const select = (name: string) =>
    act(() => {
      useMissionControl.setState({ activeConversation: 'agent_' + name })
    })
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: '  exact A  ' } })
  fireEvent.change(container.querySelector('input[type=file]')!, {
    target: { files: [new File(['test'], 'draft.txt')] },
  })
  await screen.findByText('draft.txt')
  fireEvent.click(screen.getByRole('checkbox'))
  select('Mira')
  await screen.findByText('Mira only')
  await act(async () =>
    finish({ messages: [{ conversation_id: 'agent_Atlas', id: 1, content: 'obsolete' }], total: 1 }),
  )
  expect(screen.queryByText('obsolete')).toBeNull()
  expect(screen.queryByText('draft.txt')).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
  select('Atlas')
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('  exact A  '))
  expect(screen.getByText('draft.txt')).toBeVisible()
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  for (const next of [
    { ...user, id: 2 },
    { ...user, id: 2, workspace_id: 2 },
  ]) {
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'private' } })
    vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(() => {}))
    act(() => useMissionControl.getState().setCurrentUser(next))
    expect(useMissionControl.getState()).toMatchObject({
      agents: [],
      conversations: [],
      activeConversation: null,
    })
    expect(screen.queryByText(/Atlas/)).toBeNull()
    select('Atlas')
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
    expect(screen.queryByText('draft.txt')).toBeNull()
  }
})

it('checks the original gateway receipt after a lost response and never replays', async () => {
  const user = { tenant_id: 1, workspace_id: 1, id: 1 } as NonNullable<
    ReturnType<typeof useMissionControl.getState>['currentUser']
  >
  const id = 'session:gateway:sample'
  useMissionControl.setState({
    currentUser: user,
    activeConversation: id,
    conversations: [
      {
        id,
        participants: [],
        updatedAt: 1,
        unreadCount: 0,
        source: 'session',
        session: { sessionId: 'sample', sessionKey: 'bound', agent: 'Atlas', sessionKind: 'gateway' },
      },
    ],
  })
  const sent: string[] = []
  vi.mocked(apiFetch).mockImplementation(async (url, options) => {
    if (url === '/api/agents') return { agents: [] }
    if (options?.body) {
      sent.push(JSON.parse(String(options.body)).nonce)
      throw new Error('dropped')
    }
    if (sent.length && url.includes('conversation_id=agent_Atlas') && url.includes('nonce=' + sent[0]))
      return { receipt: 87 }
    return { messages: [] }
  })
  render(<ChatWorkspace />)
  const input = screen.getByPlaceholderText(/Send message to this agent session/)
  fireEvent.change(input, { target: { value: 'gateway draft' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByText(/Saved as message #87/)
  expect(sent).toHaveLength(1)
  expect(input).toHaveValue('')
  vi.mocked(apiFetch).mockClear()
  act(() => useMissionControl.getState().setCurrentUser({ ...user, id: 22 }))
  expect(vi.mocked(apiFetch).mock.calls.some(([url]) => url.includes('transcript'))).toBe(false)
})

it('discards delayed session discovery and ignores stale shared routing data', async () => {
  const user = { tenant_id: 1, workspace_id: 1, id: 1 } as NonNullable<
    ReturnType<typeof useMissionControl.getState>['currentUser']
  >
  useMissionControl.setState({ currentUser: user })
  let release!: (data: unknown) => void
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (url === '/api/sessions')
      return new Promise((resolve) => {
        release = resolve
      })
    if (url === '/api/agents') return { agents: [] }
    return {}
  })
  render(<ChatWorkspace />)
  const load = poll.mock.calls.find(([, interval]) => interval === 30000)![0]
  const outstanding = load()
  act(() => useMissionControl.getState().setCurrentUser({ ...user, workspace_id: 2 }))
  await act(async () => {
    useMissionControl.setState({
      agents: [{ name: 'Previous', session_key: 'obsolete' }] as ReturnType<
        typeof useMissionControl.getState
      >['agents'],
    })
    release({ sessions: [{ id: 'Old', key: 'obsolete', agent: 'Previous' }] })
    await outstanding
  })
  expect(useMissionControl.getState().conversations).toEqual([])
  expect(screen.queryByText(/Previous|obsolete/)).toBeNull()
})
