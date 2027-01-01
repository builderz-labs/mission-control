import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { apiFetch } from '@/lib/api-client'
import { AgentSquadPanelPhase3 } from './agent-squad-panel-phase3'
import { useSharedRead } from '@/lib/use-shared-read'
import { OrchestrationBar } from './orchestration-bar'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(location.search) }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }))
beforeEach(() => {
  useMissionControl.getState().setCurrentUser({ id: 1, username: 'test', display_name: 'Test', role: 'viewer', workspace_id: 1 })
})

const original = useMissionControl.getState()
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/agents')
  useMissionControl.setState(original, true)
  vi.resetAllMocks()
  vi.useRealTimers()
})

const listReads = () => vi.mocked(apiFetch).mock.calls.map(([url]) => url).filter(url => url.startsWith('/api/agents'))
const willow = { id: 1, name: 'Willow', status: 'idle', role: 'Developer' }
function workspace() {
  return <><OrchestrationBar /><AgentSquadPanelPhase3 /></>
}

it('shares one bootstrap list across command and squad, retaining filters and manual refresh with SSE', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  vi.mocked(apiFetch).mockImplementation(async url => {
    if (url === '/api/connect') return { connections: [] }
    if (url === '/api/workflows') return { templates: [] }
    const agents = url.includes('?') ? [willow, { ...willow, id: 2, name: 'Hidden', hidden: 1 }] : [willow]
    return { agents }
  })
  render(workspace())
  await screen.findByRole('button', { name: 'Willow' })
  expect(listReads()).toEqual(['/api/agents'])
  fireEvent.click(screen.getByText('tabCommand · toolsTab'))
  expect(screen.getByRole('option', { name: /Willow/ })).toBeVisible()
  expect(screen.getByText('Show hidden')).not.toBeVisible()
  fireEvent.click(screen.getByText('Manage'))
  fireEvent.click(screen.getByText('live', { exact: false }))
  fireEvent.click(screen.getByText('Show hidden'))
  await screen.findByRole('button', { name: 'Hidden' })
  expect(screen.getByText('Manage · Showing hidden · Manual refresh')).toBeVisible()
  expect(screen.queryByRole('option', { name: /Hidden/ })).toBeNull()
  fireEvent.click(screen.getByText('refresh'))
  await waitFor(() => expect(listReads()).toEqual(['/api/agents', '/api/agents?show_hidden=true', '/api/agents?show_hidden=true']))
  fireEvent.click(screen.getByText('Showing hidden'))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Hidden' })).toBeNull())
  expect(listReads().at(-1)).toBe('/api/agents')
})

function mockRows(rows: Array<typeof willow & { hidden?: number; session_key?: string }>) {
  vi.mocked(apiFetch).mockImplementation(async path => {
    if (path === '/api/connect') return { connections: [] }
    if (path === '/api/workflows') return { templates: [] }
    if (path.startsWith('/api/agents?') || path === '/api/agents') return { agents: rows }
    return Response.json({})
  })
}

it('opens an authorized search result and removes only agentId on Escape', async () => {
  history.replaceState(null, '', '/agents?view=grid&agentId=1#agents')
  mockRows([willow])
  const view = render(workspace())
  await screen.findByRole('dialog', { name: 'Willow' })
  expect(screen.getByRole('button', { name: 'Close agent details' })).toHaveFocus()
  fireEvent.keyDown(document, { key: 'Escape' })
  view.rerender(workspace())
  expect(location.search + location.hash).toBe('?view=grid#agents')
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus())
})

it('offers a filter action for hidden rows and never opens a missing id', async () => {
  history.replaceState(null, '', '/agents?agentId=1')
  mockRows([{ ...willow, hidden: 1 }])
  const view = render(workspace())
  fireEvent.click(await screen.findByRole('button', { name: 'Show agent' }))
  await screen.findByRole('dialog', { name: 'Willow' })
  history.replaceState(null, '', '/agents?agentId=99')
  view.rerender(workspace())
  await screen.findByText('Agent unavailable in this list.')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(vi.mocked(apiFetch).mock.calls.some(([path]) => path.includes('/agents/99'))).toBe(false)
})

it('rejects stale agent rows and direct snapshots after a tenant change', async () => {
  history.replaceState(null, '', '/agents?agentId=1')
  const oldList = Promise.withResolvers<unknown>()
  const oldConnections = Promise.withResolvers<unknown>()
  vi.mocked(apiFetch).mockImplementation(async path => {
    if (path === '/api/connect') return oldConnections.promise
    if (path === '/api/workflows') return { templates: [] }
    return oldList.promise
  })
  render(workspace())
  mockRows([{ ...willow, id: 2, name: 'Birch' }])
  act(() => useMissionControl.setState({ activeTenant: { id: 2 } as NonNullable<typeof original.activeTenant> }))
  await screen.findByText('Agent unavailable in this list.')
  await act(async () => {
    oldList.resolve({ agents: [willow] })
    oldConnections.resolve({ connections: [{ id: 3, agent_id: 2, status: 'disconnected', updated_at: 123 }] })
  })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText(/Willow/)).toBeNull()
  expect(screen.queryByText(/Direct disconnect recorded/)).toBeNull()
  expect(screen.getByRole('button', { name: 'Birch' })).toBeVisible()
})

it('resumes scheduled reads after SSE stops and revalidates on return to the tab', async () => {
  vi.useFakeTimers()
  mockRows([willow])
  useMissionControl.getState().setConnection({ sseConnected: true })
  await act(async () => { render(workspace()) })
  await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
  expect(listReads()).toHaveLength(1)
  act(() => useMissionControl.getState().setConnection({ sseConnected: false }))
  await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
  expect(listReads()).toHaveLength(2)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(listReads()).toHaveLength(3)
})

it('keeps visible command labels and accessible names while composing and sending', async () => {
  mockRows([{ ...willow, session_key: 'fixture' }])
  render(workspace())
  await screen.findByRole('button', { name: 'Willow' })
  const tools = screen.getByText('tabCommand · toolsTab')
  expect(tools.closest('details')).not.toHaveAttribute('open')
  expect(screen.getByRole('button', { name: 'refresh' })).toBeVisible()
  fireEvent.click(tools)
  const recipient = screen.getByRole('combobox', { name: 'recipientLabel' })
  const message = screen.getByRole('textbox', { name: 'message' })
  const send = screen.getByRole('button', { name: 'send' })
  expect(screen.getByRole('button', { name: 'tabCommand' })).toHaveAttribute('aria-pressed', 'true')
  expect(send).toBeDisabled()
  fireEvent.change(recipient, { target: { value: 'Willow' } })
  fireEvent.change(message, { target: { value: 'Check queue' } })
  expect(screen.getByText('recipientLabel')).toBeVisible()
  expect(screen.getByText('message')).toBeVisible()
  expect(message).not.toHaveAttribute('placeholder')
  fireEvent.click(tools)
  expect(message).not.toBeVisible()
  fireEvent.click(tools)
  expect(recipient).toHaveValue('Willow')
  expect(message).toHaveValue('Check queue')
  expect(send).toBeEnabled()
  const pending = Promise.withResolvers<unknown>()
  vi.mocked(apiFetch).mockReturnValueOnce(pending.promise)
  fireEvent.click(send)
  expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
  expect(send).toHaveAttribute('aria-busy', 'true')
  await act(async () => { pending.resolve({}) })
  expect(screen.getByText('Message sent to Willow')).toHaveAttribute('role', 'status')
  expect(message).toHaveValue('')
})

it('ignores a late unscoped shell preload after a scoped response', async () => {
  mockRows([willow])
  render(workspace())
  await screen.findByRole('button', { name: 'Willow' })
  await act(async () => { useMissionControl.getState().setAgents([{ ...willow, name: 'Old tenant', status: 'idle', created_at: 1, updated_at: 1 }]) })
  expect(screen.queryByText(/Old tenant/)).toBeNull()
  fireEvent.click(screen.getByText('tabCommand · toolsTab'))
  expect(screen.getByRole('option', { name: /Willow/ })).toBeVisible()
})

it('checks a linked id beyond the visible page using the authorized detail route', async () => {
  history.replaceState(null, '', '/agents?agentId=55')
  vi.mocked(apiFetch).mockImplementation(async (path, options) => {
    if (path === '/api/connect') return { connections: [] }
    if (path === '/api/workflows') return { templates: [] }
    if (path.startsWith('/api/agents?')) return { agents: [willow], total: 55 }
    const payload = { agent: { ...willow, id: 55, name: 'Birch' } }
    return options?.raw ? Response.json(payload) : payload
  })
  render(workspace())
  expect(await screen.findByRole('dialog', { name: 'Birch' })).toBeVisible()
})

it('revalidates new SSE rows and retains status updates after a late preload', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  mockRows([willow])
  render(workspace())
  await screen.findByRole('button', { name: 'Willow' })
  const birch = { ...willow, id: 2, name: 'Birch', status: 'idle' as const, created_at: 1, updated_at: 1 }
  mockRows([willow, birch])
  act(() => useMissionControl.getState().addAgent(birch))
  await screen.findByRole('button', { name: 'Birch' })
  await act(async () => { useMissionControl.getState().setAgents([{ ...birch, name: 'Wrong scope' }]) })
  act(() => useMissionControl.getState().updateAgent(2, { status: 'busy' }))
  expect(screen.getByText('Reported status: busy')).toBeVisible()
  expect(screen.queryByText(/Wrong scope/)).toBeNull()
  expect(listReads()).toHaveLength(3)
})

it('supersedes a pending bootstrap when an SSE creation arrives', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  const pending = Promise.withResolvers<unknown>()
  vi.mocked(apiFetch).mockImplementation(async path => {
    if (path === '/api/connect') return { connections: [] }
    if (path === '/api/workflows') return { templates: [] }
    return pending.promise
  })
  render(workspace())
  await waitFor(() => expect(listReads()).toHaveLength(1))
  const birch = { ...willow, id: 2, name: 'Birch', status: 'idle' as const, created_at: 1, updated_at: 1 }
  mockRows([willow, birch])
  act(() => useMissionControl.getState().addAgent(birch))
  await screen.findByRole('button', { name: 'Birch' })
  await act(async () => { pending.resolve({ agents: [willow] }) })
  expect(screen.getByRole('button', { name: 'Birch' })).toBeVisible()
  expect(listReads()).toHaveLength(2)
})

it('does not present a persisted online registration as current presence', async () => {
  mockRows([{ ...willow, status: 'online' }])
  render(workspace())
  await screen.findByText('Presence unknown')
  fireEvent.click(screen.getByText('tabFleet'))
  expect(screen.queryByText(/online/i)).toBeNull()
  expect(screen.getByText('Reported status: unknown')).toBeVisible()
})

it('shares exact paths with a second consumer without polling under SSE or manual mode', async () => {
  vi.useFakeTimers()
  mockRows([willow])
  useMissionControl.getState().setConnection({ sseConnected: true })
  function Peer() {
    useSharedRead('/api/agents', null)
    return null
  }
  await act(async () => { render(<><Peer />{workspace()}</>) })
  expect(listReads()).toEqual(['/api/agents'])
  fireEvent.click(screen.getByText('live', { exact: false }))
  act(() => useMissionControl.getState().setConnection({ sseConnected: false }))
  await act(async () => { await vi.advanceTimersByTimeAsync(61000) })
  expect(listReads()).toHaveLength(1)
  await act(async () => { fireEvent.click(screen.getByText('Show hidden')) })
  expect(listReads()).toEqual(['/api/agents', '/api/agents?show_hidden=true'])
  await act(async () => { fireEvent.click(screen.getByText('refresh')) })
  expect(listReads()).toHaveLength(3)
  expect(vi.mocked(apiFetch).mock.calls.filter(([url]) => url === '/api/connect')).toHaveLength(2)
})

it('refreshes the shared list after a successful status write without checking direct connections again', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  let status = 'idle'
  vi.mocked(apiFetch).mockImplementation(async (path, options) => {
    if (path === '/api/connect') return { connections: [] }
    if (path === '/api/workflows') return { templates: [] }
    if (path === '/api/agents' && options?.method === 'PUT') {
      status = 'busy'
      return { ok: true }
    }
    if (path === '/api/agents') return { agents: [{ ...willow, status }] }
    return Response.json({})
  })
  render(workspace())
  fireEvent.click(await screen.findByRole('button', { name: 'Willow' }))
  fireEvent.click(screen.getByRole('button', { name: 'busy' }))
  await waitFor(() => expect(screen.getAllByText('Reported status: busy')).toHaveLength(2))
  const calls = vi.mocked(apiFetch).mock.calls
  expect(calls.filter(([url]) => url === '/api/agents').map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET'])
  expect(calls.filter(([url]) => url === '/api/connect')).toHaveLength(1)
})
