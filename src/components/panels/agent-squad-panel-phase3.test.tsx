import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { AgentSquadPanelPhase3 } from './agent-squad-panel-phase3'
import { apiFetch } from '@/lib/api-client'
import { useMissionControl } from '@/store'

const { agent } = vi.hoisted(() => ({
  agent: { id: 1, name: 'Willow', role: 'Developer', status: 'idle', last_seen: Math.floor(Date.now() / 1000) },
}))
const fixture: { current?: typeof agent } = {}

vi.mock('@/lib/api-client', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }))
beforeEach(() => {
  useMissionControl.getState().setCurrentUser({ id: 1, username: 'test', display_name: 'Test', role: 'viewer', workspace_id: 1 })
})
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
function mockSnapshot(connections: unknown[]) {
  vi.mocked(apiFetch).mockImplementation(async path => {
    if (path === '/api/connect') return { connections }
    if (path.startsWith('/api/agents/')) return Response.json({})
    return { agents: [fixture.current ?? agent] }
  })
}

afterEach(() => {
  fixture.current = undefined
  cleanup()
  useMissionControl.getState().setAgents([])
  useMissionControl.getState().setConnection({ sseConnected: false })
  vi.resetAllMocks()
})

it('separates registration and reported idle from connectivity', async () => {
  mockSnapshot([])
  render(<AgentSquadPanelPhase3 />)
  await screen.findByText(/Direct connections checked/)
  expect(screen.getByText('Registered')).toBeVisible()
  expect(screen.getByText('Reported status: idle')).toBeVisible()
  expect(await screen.findByText('Direct connection unknown')).toBeVisible()
  expect(screen.queryByTitle('Recent heartbeat')).toBeNull()
  expect(screen.queryByRole('button', { name: 'wake' })).toBeNull()
})

const now = Math.floor(Date.now() / 1000)
const connection = { id: 2, agent_id: 1, created_at: now - 900, updated_at: now, status: 'connected', last_heartbeat: now }

it.each([
  [{ ...connection, agent_id: 2 }, 'Direct connection unknown'],
  [{ ...connection, created_at: now + 60 }, 'Direct connection unknown'],
  [{ ...connection, last_heartbeat: null }, 'Direct connection unknown'],
  [{ ...connection, last_heartbeat: now + 3600 }, 'Direct connection unknown'],
  [{ ...connection, last_heartbeat: now - 601 }, 'over 10 min old'],
  [{ ...connection, status: 'disconnected' }, 'Direct disconnect recorded'],
  [{ ...connection, created_at: now }, 'Direct connection recorded'],
  [connection, 'Direct heartbeat'],
] as const)('uses the latest direct record %j', async (row, label) => {
  mockSnapshot([row, { ...row, id: 1, status: 'connected' }])
  render(<AgentSquadPanelPhase3 />)
  await screen.findByText(/Direct connections checked/)
  expect(screen.getByText(new RegExp(label))).toBeVisible()
  expect(screen.getByText('Reported status: idle')).toBeVisible()
})

it('expires a confirmed heartbeat without another fetch', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  vi.useFakeTimers()
  try {
    vi.setSystemTime(now * 1000)
    mockSnapshot([connection])
    await act(async () => { render(<AgentSquadPanelPhase3 />) })
    act(() => vi.advanceTimersByTime(600000))
    expect(screen.getByText(/Direct heartbeat/)).toBeVisible()
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByText(/over 10 min old/)).toBeVisible()
    expect(vi.mocked(apiFetch).mock.calls.map(([path]) => path)).toEqual(['/api/connect', '/api/agents'])
  } finally {
    vi.useRealTimers()
  }
})

it('clears prior evidence when a manual refresh fails', async () => {
  mockSnapshot([connection])
  render(<AgentSquadPanelPhase3 />)
  await screen.findByText(/Direct heartbeat/)
  vi.mocked(apiFetch).mockImplementation(async path => {
    if (path === '/api/connect') throw new Error('Unavailable')
    if (path.startsWith('/api/agents/')) return Response.json({})
    return { agents: [fixture.current ?? agent] }
  })
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
  expect(await screen.findByText('Direct connection unknown')).toBeVisible()
})

it('keeps the detail report separate from the direct connection when changing status', async () => {
  mockSnapshot([{ ...connection, status: 'disconnected' }])
  render(<AgentSquadPanelPhase3 />)
  await screen.findByText(/Direct disconnect recorded/)
  const opener = screen.getByRole('button', { name: 'Willow' })
  opener.focus()
  fireEvent.click(opener)
  expect(screen.getByRole('button', { name: 'Close agent details' })).toHaveFocus()
  expect(screen.getAllByText(/Direct disconnect recorded/)).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: 'busy' }))
  expect(await screen.findByText('Reported status: busy')).toBeVisible()
  expect(screen.getByRole('button', { name: 'busy' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getAllByText(/Direct disconnect recorded/)).toHaveLength(2)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(opener).toHaveFocus()
})

it('keeps Wake available for a configured session without implying connectivity', async () => {
  mockSnapshot([])
  const configured = { ...agent, status: 'busy', session_key: 'fixture', runtime_type: 'claude', taskStats: { in_progress: 1 } }
  fixture.current = configured
  render(<AgentSquadPanelPhase3 />)
  await screen.findByText(/Direct connections checked/)
  expect(screen.getByText('Reported status: busy')).toBeVisible()
  expect(screen.getByText('Direct connection unknown')).toBeVisible()
  expect(screen.getByRole('button', { name: 'wake' })).toBeEnabled()
})

it('requires an advancing heartbeat after mount and rejects replay, future, stale and restarted snapshots', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  vi.useFakeTimers()
  try {
    vi.setSystemTime(now * 1000)
    const snapshot = (time: number) => mockSnapshot([{ ...connection, last_heartbeat: time, updated_at: time }])
    const check = async (time: number) => {
      snapshot(time)
      await act(async () => { fireEvent.click(screen.getByText('refresh')) })
    }
    snapshot(now)
    const view = await act(async () => render(<AgentSquadPanelPhase3 />))
    expect(screen.getByText('Presence unknown')).toBeVisible()
    act(() => vi.advanceTimersByTime(2000))
    await check(now + 2)
    const pulse = screen.getByText('Presence: recent direct heartbeat').previousElementSibling
    expect(pulse).toHaveAttribute('aria-hidden', 'true')
    expect(pulse?.querySelector('svg')).not.toBeNull()
    await check(now + 2)
    expect(screen.getByText('Presence unknown')).toBeVisible()
    await check(now + 4)
    expect(screen.getByText('Presence unknown')).toBeVisible()
    act(() => vi.advanceTimersByTime(3000))
    await check(now + 5)
    expect(screen.getByText('Presence: recent direct heartbeat')).toBeVisible()
    view.unmount()
    await act(async () => { render(<AgentSquadPanelPhase3 />) })
    expect(screen.getByText('Presence unknown')).toBeVisible()
    act(() => vi.advanceTimersByTime(2000))
    await check(now + 7)
    expect(screen.getByText('Presence: recent direct heartbeat')).toBeVisible()
    act(() => vi.advanceTimersByTime(601000))
    expect(screen.getByText('Presence unknown')).toBeVisible()
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['idle', '○'], ['busy', '~'], ['offline', '−'], ['error', '!'], ['online', '?'],
])('pairs %s with a decorative shape and a single readable label', async (status, mark) => {
  fixture.current = { ...agent, status }
  mockSnapshot([])
  render(<AgentSquadPanelPhase3 />)
  const report = await screen.findByText(`Reported status: ${status === 'online' ? 'unknown' : status}`)
  expect(report.previousElementSibling).toHaveAttribute('aria-hidden', 'true')
  expect(report.previousElementSibling).toHaveTextContent(mark)
  expect(screen.getByText('Presence unknown').previousElementSibling).toHaveTextContent('?')
  expect(screen.getByText('Registered').previousElementSibling).toHaveAttribute('aria-hidden', 'true')
})

it('keeps stale and disconnected evidence visually separate from presence', async () => {
  mockSnapshot([{ ...connection, last_heartbeat: now - 700 }])
  render(<AgentSquadPanelPhase3 />)
  expect((await screen.findByText(/over 10 min old/)).previousElementSibling).toHaveTextContent('◷')
  expect(screen.getByText('Presence unknown').previousElementSibling?.querySelector('svg')).toBeNull()
  mockSnapshot([{ ...connection, status: 'disconnected' }])
  fireEvent.click(screen.getByText('refresh'))
  expect((await screen.findByText(/Direct disconnect recorded/)).previousElementSibling).toHaveTextContent('×')
  expect(screen.getByText('Presence unknown').previousElementSibling).toHaveAttribute('aria-hidden', 'true')
})
