import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { AuditTrailPanel } from './audit-trail-panel'
import { SecurityAuditPanel } from './security-audit-panel'
import { CostTrackerPanel } from './cost-tracker-panel'

vi.mock('next-intl', () => {
  const translate = (key: string) => key
  return { useTranslations: () => translate }
})
vi.mock('recharts', () => ({ ResponsiveContainer: () => null, LineChart: () => null,
  PieChart: () => null, Pie: () => null, Cell: () => null, Line: () => null, XAxis: () => null,
  YAxis: () => null, CartesianGrid: () => null, Tooltip: () => null, Legend: () => null,
  BarChart: () => null, Bar: () => null }))

const admin = { id: 1, username: 'test', display_name: 'Test', role: 'admin' as const, workspace_id: 1, tenant_id: 1 }
const initial = useMissionControl.getState()
const request = vi.fn<typeof fetch>()
const paths = () => request.mock.calls.map(([url]) => url)
const settle = async () => { await act(async () => {}) }
const security = {
  posture: { score: 75, level: 'secure' }, scan: { score: 75, overall: 'secure', categories: {} },
  authEvents: { recentEvents: [] }, agentTrust: { agents: [] }, secretExposures: { recent: [] },
  mcpAudit: { topTools: [] }, rateLimits: { byIp: [] }, injectionAttempts: { recent: [] }, timeline: [],
}
const summary = { totalCost: 1.25, totalTokens: 32, requestCount: 2, avgTokensPerRequest: 16, avgCostPerRequest: 0.625 }

beforeEach(() => {
  vi.useFakeTimers()
  initial.setCurrentUser(admin)
  request.mockReset().mockImplementation(async (url, options) => {
    if (options?.method && options.method !== 'GET') throw new Error('Unexpected mutation')
    switch (url) {
      case '/api/audit?limit=50&offset=0':
      case '/api/audit?limit=50&offset=50':
      case '/api/audit?actor=Alice&limit=50&offset=0':
        return Response.json({ events: [], total: 51 })
      case '/api/security-audit?timeframe=day':
      case '/api/security-audit?timeframe=week':
        return Response.json(security)
      case '/api/agents/evals?timeframe=day':
        return Response.json({ error: 'Missing required parameter: agent' }, { status: 400 })
      case '/api/tokens?action=session-costs&timeframe=day':
        return Response.json({ error: 'Invalid action', action: 'session-costs' }, { status: 400 })
      case '/api/tokens?action=stats&timeframe=day':
        return Response.json({ summary, sessions: { 'fixture:chat': summary }, models: {}, timeframe: 'day', recordCount: 2 })
      case '/api/tokens?action=trends&timeframe=day':
        return Response.json({ trends: [], timeframe: 'day' })
      case '/api/tokens/by-agent?days=1':
        return Response.json({ agents: [], summary: { total_cost: 1.25, agent_count: 1 } })
      case '/api/tokens?action=task-costs&timeframe=day':
        return Response.json({ tasks: [], agents: {}, summary, unattributed: summary, timeframe: 'day' })
      default: throw new Error('Unexpected GET ' + url)
    }
  })
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  cleanup()
  useMissionControl.setState(initial, true)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('reads Audit once on entry, page, refresh, filter and connected poll', async () => {
  render(<AuditTrailPanel />)
  await settle()
  const first = '/api/audit?limit=50&offset=0'
  expect(paths()).toEqual([first])
  fireEvent.click(screen.getByText('next'))
  await settle()
  fireEvent.click(screen.getByText('refresh'))
  await settle()
  fireEvent.click(screen.getByText('refresh'))
  await settle()
  fireEvent.change(screen.getByPlaceholderText('filterByActor'), { target: { value: 'Alice' } })
  await settle()
  const filtered = '/api/audit?actor=Alice&limit=50&offset=0'
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(paths()).toEqual([first, '/api/audit?limit=50&offset=50', first, first, filtered])
  act(() => initial.setConnection({ isConnected: true }))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(paths().at(-1)).toBe(filtered)
  expect(request).toHaveBeenCalledTimes(6)
})

it('requests only the scoped Security report and refreshes on timeframe changes', async () => {
  render(<SecurityAuditPanel />)
  await settle()
  expect(paths()).toEqual(['/api/security-audit?timeframe=day'])
  expect(screen.getAllByText('75').length).toBeGreaterThan(0)
  fireEvent.click(screen.getByText('timeframeWeek'))
  await settle()
  expect(paths()).toEqual(['/api/security-audit?timeframe=day', '/api/security-audit?timeframe=week'])
})

it('uses session stats without another request or invented input and output totals', async () => {
  render(<CostTrackerPanel />)
  await settle()
  fireEvent.click(screen.getByText('Sessions'))
  await settle()
  expect(paths()).toEqual(['/api/tokens?action=stats&timeframe=day', '/api/tokens?action=trends&timeframe=day',
    '/api/tokens/by-agent?days=1', '/api/tokens?action=task-costs&timeframe=day'])
  expect(screen.getByText('fixture:chat')).toBeTruthy()
  expect(screen.getByText('$1.2500')).toBeTruthy()
  expect(screen.queryByText(/inShort|outShort/)).toBeNull()
})

it('keeps Audit permission errors visible and retries only on request', async () => {
  request.mockResolvedValueOnce(Response.json({}, { status: 403 }))
  render(<AuditTrailPanel />)
  await settle()
  expect(screen.getByRole('alert')).toHaveTextContent('adminRequired')
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('refresh'))
  await settle()
  expect(screen.getByText('noEvents')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('shows Security errors and never requests an arbitrary agent', async () => {
  request.mockResolvedValueOnce(Response.json({}, { status: 403 }))
  render(<SecurityAuditPanel />)
  await settle()
  expect(screen.getByRole('alert')).toHaveTextContent('error')
  fireEvent.click(screen.getByText('retry'))
  await settle()
  expect(screen.getByText(/noEvalData/)).toBeTruthy()
  expect(paths()).toEqual(['/api/security-audit?timeframe=day', '/api/security-audit?timeframe=day'])
})

it('distinguishes missing cost from measured zero and a legitimately empty result', async () => {
  request.mockResolvedValueOnce(Response.json({ summary, models: {}, timeframe: 'day',
    sessions: { fixture: { ...summary, totalCost: null } } }))
  render(<CostTrackerPanel />)
  await settle()
  fireEvent.click(screen.getByText('Sessions'))
  expect(screen.getByRole('alert')).toHaveTextContent('error')
  expect(screen.queryByText('$0.0000')).toBeNull()
  request.mockResolvedValueOnce(Response.json({ summary, models: {}, timeframe: 'day',
    sessions: { fixture: { ...summary, totalCost: 0 } } }))
  fireEvent.click(screen.getByText('retry'))
  await settle()
  expect(screen.getAllByText('$0.0000').length).toBeGreaterThan(0)
  request.mockResolvedValueOnce(Response.json({ summary, models: {}, timeframe: 'day', sessions: {} }))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(screen.getByText('noSessionCostData')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(12)
})

it('ignores a late response from the previous audit filter', async () => {
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  render(<AuditTrailPanel />)
  fireEvent.change(screen.getByPlaceholderText('filterByActor'), { target: { value: 'Alice' } })
  await settle()
  await act(async () => { finish(Response.json({ events: [], total: 0 })) })
  expect(screen.getByText('next')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('drops delayed reports on permission loss and clears global posture', async () => {
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  render(<SecurityAuditPanel />)
  render(<AuditTrailPanel />)
  await settle()
  act(() => initial.setCurrentUser({ ...admin, role: 'viewer' }))
  await act(async () => { finish(Response.json(security)) })
  expect(screen.getAllByText('adminRequired')).toHaveLength(2)
  expect(useMissionControl.getState().securityPosture).toBeUndefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(request).toHaveBeenCalledTimes(2)
})

it('discards old workspace session costs even when a pending refresh finishes late', async () => {
  render(<CostTrackerPanel />)
  await settle()
  fireEvent.click(screen.getByText('Sessions'))
  expect(screen.getByText('fixture:chat')).toBeTruthy()
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  request.mockResolvedValueOnce(Response.json({ summary, sessions: {}, models: {}, timeframe: 'day' }))
  act(() => initial.setCurrentUser({ ...admin, workspace_id: 2 }))
  expect(screen.queryByText('fixture:chat')).toBeNull()
  await settle()
  await act(async () => { finish(Response.json({ summary, sessions: { old: summary }, models: {}, timeframe: 'day' })) })
  fireEvent.click(screen.getByText('Sessions'))
  expect(screen.getByText('noSessionCostData')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(12)
})

it('cancels old cost requests before their late 401 can expire a new login', async () => {
  const expired = vi.fn()
  window.addEventListener('mc:auth-expired', expired)
  try {
    let finish!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    render(<CostTrackerPanel />)
    act(() => initial.setCurrentUser({ ...admin, id: 2 }))
    expect(request.mock.calls.slice(0, 4).every(([, options]) => options?.signal?.aborted)).toBe(true)
    await act(async () => { finish(Response.json({}, { status: 401 })) })
    expect(expired).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(8)
  } finally {
    window.removeEventListener('mc:auth-expired', expired)
  }
})

it('preserves all session sorts and restores the current stats order for Recent without extra reads', async () => {
  const sessions = {
    'new:chat': { totalCost: 1, totalTokens: 10, requestCount: 3 },
    'middle:chat': { totalCost: 3, totalTokens: 20, requestCount: 1 },
    'old:chat': { totalCost: 2, totalTokens: 30, requestCount: 2 },
  }
  request.mockResolvedValueOnce(Response.json({ summary, sessions, models: {}, timeframe: 'day', recordCount: 6 }))
  render(<CostTrackerPanel />)
  await settle()
  fireEvent.click(screen.getByText('Sessions'))
  await settle()
  const order = () => screen.getAllByText(/:chat$/).map(row => row.textContent)
  const [newest, middle, oldest] = Object.keys(sessions)
  expect(order()).toEqual([middle, oldest, newest])
  fireEvent.click(screen.getByText('Tokens'))
  expect(order()).toEqual([oldest, middle, newest])
  fireEvent.click(screen.getByText('Requests'))
  expect(order()).toEqual([newest, oldest, middle])
  fireEvent.click(screen.getByText('Recent'))
  expect(order()).toEqual([newest, middle, oldest])
  fireEvent.click(screen.getByText('Cost'))
  expect(order()).toEqual([middle, oldest, newest])
  expect(request).toHaveBeenCalledTimes(4)

  fireEvent.click(screen.getByText('Recent'))
  request.mockResolvedValueOnce(Response.json({
    summary, sessions: { [oldest]: sessions['old:chat'], [newest]: sessions['new:chat'] },
    models: {}, timeframe: 'day', recordCount: 5,
  }))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(order()).toEqual([oldest, newest])
  expect(screen.getByRole('button', { name: 'Recent', pressed: true })).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(8)
})

it('uses the scoped recent order even for integer session IDs', async () => {
  request.mockResolvedValueOnce(Response.json({
    summary, models: {}, timeframe: 'day', recordCount: 2,
    sessions: { '2': summary, '1': summary }, sessionOrder: ['2', '1'],
  }))
  render(<CostTrackerPanel />)
  await settle()
  fireEvent.click(screen.getByText('Sessions'))
  fireEvent.click(screen.getByText('Recent'))
  expect(screen.getAllByText(/^[12]$/, { selector: 'div.truncate' }).map(row => row.textContent)).toEqual(['2', '1'])
  expect(request).toHaveBeenCalledTimes(4)
})
