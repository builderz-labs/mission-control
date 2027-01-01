import { lazy, Suspense, type ComponentType } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Home from '@/app/[[...panel]]/page'
import { useMissionControl } from '@/store'

const { router, connect } = vi.hoisted(() => ({ router: { prefetch: vi.fn(), replace: vi.fn() }, connect: vi.fn() }))
vi.mock('next/navigation', () => ({
  usePathname: () => location.pathname, useRouter: () => router,
  useSearchParams: () => new URLSearchParams(location.search),
}))
vi.mock('next/dynamic', () => ({
  default: (load: () => Promise<ComponentType>) => {
    const Panel = lazy(async () => ({ default: await load() }))
    return () => <Suspense fallback={null}><Panel /></Suspense>
  },
}))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'void' }) }))
vi.mock('next-intl', () => ({
  useTranslations: () => Object.assign((key: string) => key, { has: () => true }),
  useLocale: () => 'en',
}))
vi.mock('@/lib/websocket', () => ({ useWebSocket: () => ({ connect }) }))
vi.mock('@/lib/use-server-events', () => ({ useServerEvents: () => {} }))
vi.mock('@/components/dashboard/dashboard', () => ({ Dashboard: () => <div>Dashboard ready</div> }))

const initial = useMissionControl.getState()
const reads: string[] = []
const agents = () => reads.filter(path => path.startsWith('/api/agents'))
const projects = () => reads.filter(path => path === '/api/projects')
const tasks = () => reads.filter(path => path === '/api/tasks' || path.startsWith('/api/tasks?'))
const snapshots = () => reads.filter(path => path === '/api/connect')

beforeEach(() => {
  sessionStorage.setItem('mc-console-warning', '1')
  history.replaceState(null, '', '/agents')
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    if (options?.method && options.method !== 'GET') throw Error('Read-only fixture')
    reads.push(path)
    const { activeTenant, currentUser } = useMissionControl.getState()
    const name = currentUser?.id === 2 ? 'Cedar' : activeTenant ? 'Juniper' : 'Willow'
    const fixtures: Record<string, unknown> = {
      '/api/auth/me': { user: { id: 1, username: 'test', display_name: 'Test', role: 'admin', workspace_id: 1 } },
      '/api/status?action=capabilities': { gateway: false },
      '/api/agents': { agents: [{ id: 7, name, role: 'Developer', status: 'idle' }] },
      '/api/connect': { connections: [] }, '/api/projects': { projects: [{ id: 8, name, ticket_prefix: 'RS' }] },
      '/api/tasks': { tasks: [] }, '/api/tasks?project_id=8': { tasks: [] },
      '/api/openclaw/doctor': { installed: false }, '/api/workflows': { templates: [] },
    }
    return Response.json(fixtures[path] ?? {})
  })
})
afterEach(() => {
  cleanup()
  useMissionControl.setState(initial, true)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  reads.length = 0
  sessionStorage.clear()
  localStorage.clear()
})

it('boots the whole Agents page once with SSE, refreshes explicitly and resets on tenant changes', async () => {
  useMissionControl.getState().setConnection({ sseConnected: true })
  render(<Home />)
  await screen.findByRole('button', { name: 'Willow' }, { timeout: 3500 })
  fireEvent.click(screen.getByText('tabCommand · toolsTab'))
  expect(screen.getByRole('option', { name: /Willow/ })).toBeVisible()
  expect(agents()).toEqual(['/api/agents'])
  expect(snapshots()).toHaveLength(1)
  expect(projects()).toHaveLength(1)
  vi.useFakeTimers()
  await act(async () => { await vi.advanceTimersByTimeAsync(61000) })
  expect(agents()).toHaveLength(1)
  fireEvent.click(screen.getByText('Agent list · live'))
  act(() => useMissionControl.getState().setConnection({ sseConnected: false }))
  await act(async () => { await vi.advanceTimersByTimeAsync(61000) })
  expect(agents()).toHaveLength(1)
  await act(async () => { fireEvent.click(screen.getByText('refresh')) })
  expect(agents()).toHaveLength(2)
  expect(snapshots()).toHaveLength(2)
  await act(async () => { useMissionControl.getState().setConnection({ sseConnected: true }) })
  expect(agents()).toHaveLength(3)
  expect(snapshots()).toHaveLength(2)
  await act(async () => { useMissionControl.getState().setActiveTenant({
    id: 2, display_name: 'Tenant B', slug: 'tenant-b', linux_user: 'tenant-b', status: 'active',
  }) })
  expect(screen.getByRole('button', { name: 'Juniper' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Willow' })).toBeNull()
  expect(agents()).toHaveLength(4)
  expect(snapshots()).toHaveLength(3)
  expect(projects()).toHaveLength(3) // Boot, reconnect and tenant change.
  expect(useMissionControl.getState().projects[0]?.name).toBe('Juniper')
})

it('keeps registry data for non-agent consumers', async () => {
  history.replaceState(null, '', '/')
  render(<Home />)
  await screen.findByText('Dashboard ready')
  await waitFor(() => expect(useMissionControl.getState().agents[0]?.name).toBe('Willow'))
  expect(agents()).toEqual(['/api/agents'])
})

it('preloads the registry if navigation leaves Agents while boot is pending', async () => {
  const request = fetch
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    if (path === '/api/onboarding') await pause
    return request(path, options)
  })
  const view = render(<Home />)
  await waitFor(() => expect(useMissionControl.getState().currentUser).toBeTruthy())
  expect(agents()).toHaveLength(0)
  history.replaceState(null, '', '/')
  view.rerender(<Home />)
  await act(async () => { release() })
  await screen.findByText('Dashboard ready')
  expect(useMissionControl.getState().agents[0]?.name).toBe('Willow')
  expect(agents()).toEqual(['/api/agents'])
})

it('polls the list alone when disconnected and preserves the explicit connection snapshot', async () => {
  render(<Home />)
  await screen.findByRole('button', { name: 'Willow' })
  expect(agents()).toEqual(['/api/agents'])
  // Start the polling interval after installing the fake clock.
  vi.useFakeTimers()
  fireEvent.click(screen.getByText('Agent list · live'))
  fireEvent.click(screen.getByText('Agent list · manual'))
  await act(async () => { await vi.advanceTimersByTimeAsync(30001) })
  expect(agents()).toHaveLength(2)
  expect(snapshots()).toHaveLength(1)
})

it('uses only the filtered registry for an agent link', async () => {
  history.replaceState(null, '', '/agents?agentId=7')
  render(<Home />)
  await screen.findByText('Agent unavailable in this list.')
  expect(agents()).toEqual(['/api/agents?show_hidden=true'])
})

it('discards an outstanding overview preload when switching to Agents during boot', async () => {
  history.replaceState(null, '', '/')
  const request = fetch
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  let pending: AbortSignal | null | undefined
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    if (path === '/api/agents' && !pending) {
      pending = options?.signal
      await pause
      return Response.json({ agents: [{ id: 7, name: 'Stale' }] })
    }
    return request(path, options)
  })
  const view = render(<Home />)
  await waitFor(() => expect(pending).toBeTruthy())
  history.replaceState(null, '', '/agents')
  view.rerender(<Home />)
  await screen.findByRole('button', { name: 'Willow' })
  expect(pending?.aborted).toBe(true)
  await act(async () => { release() })
  expect(useMissionControl.getState().agents[0]?.name).toBe('Willow')
  expect(agents()).toEqual(['/api/agents'])
})

it('shares boot reads with Tasks and keeps filtered paths, refresh and scope changes independent', async () => {
  history.replaceState(null, '', '/tasks')
  useMissionControl.getState().setConnection({ sseConnected: true })
  render(<Home />)
  await screen.findByRole('option', { name: 'Willow (RS)' })
  const totals = () => [tasks().length, agents().length, projects().length]
  expect(totals()).toEqual([1, 1, 1])
  expect(useMissionControl.getState().agents[0]?.name).toBe('Willow')
  expect(useMissionControl.getState().projects[0]?.name).toBe('Willow')
  await act(async () => { fireEvent.click(screen.getByTitle('refresh')) })
  expect(totals()).toEqual([2, 2, 2])
  await act(async () => {
    fireEvent.change(screen.getByRole('combobox', { name: 'project' }), { target: { value: '8' } })
  })
  expect(tasks()).toEqual(['/api/tasks', '/api/tasks', '/api/tasks?project_id=8'])
  expect(totals()).toEqual([3, 2, 2])
  act(() => useMissionControl.getState().setConnection({ sseConnected: false }))
  await act(async () => { useMissionControl.getState().setConnection({ sseConnected: true }) })
  expect(totals()).toEqual([4, 3, 3])
  expect(tasks().at(-1)).toBe('/api/tasks?project_id=8')
  await act(async () => { useMissionControl.getState().setActiveTenant({
    id: 2, display_name: 'Tenant B', slug: 'tenant-b', linux_user: 'tenant-b', status: 'active',
  }) })
  expect(totals()).toEqual([5, 4, 4])
  expect(useMissionControl.getState().projects[0]?.name).toBe('Juniper')
  expect(useMissionControl.getState().agents[0]?.name).toBe('Juniper')
  await act(async () => { useMissionControl.getState().setCurrentUser({
    id: 2, username: 'second', display_name: 'Second', role: 'admin', workspace_id: 2,
  }) })
  expect(totals()).toEqual([6, 5, 5])
  expect(useMissionControl.getState().projects[0]?.name).toBe('Cedar')
  expect(useMissionControl.getState().agents[0]?.name).toBe('Cedar')
})

it('finishes boot without attempting scoped reads when there is no user', async () => {
  history.replaceState(null, '', '/')
  const request = fetch
  vi.stubGlobal('fetch', (path: string, options?: RequestInit) =>
    path === '/api/auth/me' ? Promise.resolve(Response.json({})) : request(path, options))
  render(<Home />)
  await screen.findByText('Dashboard ready')
  expect(agents()).toHaveLength(0)
  expect(projects()).toHaveLength(0)
})

it('finishes hidden boot and shares one snapshot when the tab becomes visible', async () => {
  history.replaceState(null, '', '/tasks')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    render(<Home />)
    await waitFor(() => expect(useMissionControl.getState().bootComplete).toBe(true))
    await screen.findByRole('main')
    expect([...agents(), ...projects(), ...tasks()]).toEqual([])
    hidden.mockReturnValue(false)
    fireEvent(document, new Event('visibilitychange'))
    await screen.findByRole('option', { name: 'Willow (RS)' })
    expect([tasks().length, agents().length, projects().length]).toEqual([1, 1, 1])
  } finally { hidden.mockRestore() }
})

it('rejects late registry and project responses after a session change', async () => {
  history.replaceState(null, '', '/')
  const request = fetch
  const pending: AbortSignal[] = []
  let resume!: () => void
  const delay = new Promise<void>(resolve => { resume = resolve })
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    const response = await request(path, options)
    if ((path === '/api/agents' || path === '/api/projects') && pending.length < 2) {
      pending.push(options!.signal!)
      await delay
    }
    return response
  })
  render(<Home />)
  await waitFor(() => expect(pending).toHaveLength(2))
  await act(async () => { useMissionControl.getState().setCurrentUser({
    id: 2, username: 'second', display_name: 'Second', role: 'admin', workspace_id: 2,
  }) })
  await screen.findByText('Dashboard ready')
  expect(pending.every(signal => signal.aborted)).toBe(true)
  await act(async () => { resume() })
  expect([agents().length, projects().length]).toEqual([2, 2])
  expect(useMissionControl.getState().projects[0]?.name).toBe('Cedar')
  expect(useMissionControl.getState().agents[0]?.name).toBe('Cedar')
  act(() => useMissionControl.getState().setCurrentUser(null))
  expect(useMissionControl.getState().projects).toEqual([])
  expect(useMissionControl.getState().agents).toEqual([])
})

it('allows a failed project preload to recover on explicit board refresh', async () => {
  history.replaceState(null, '', '/tasks')
  const request = fetch
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    const response = await request(path, options)
    return path === '/api/projects' && projects().length === 1 ? new Response(null, { status: 503 }) : response
  })
  render(<Home />)
  fireEvent.click(await screen.findByTitle('refresh'))
  await screen.findByRole('option', { name: 'Willow (RS)' })
  expect([tasks().length, agents().length, projects().length]).toEqual([2, 2, 2])
})

it('reuses one set of reads when entering Tasks with a previously booted store', async () => {
  history.replaceState(null, '', '/tasks')
  useMissionControl.setState({
    bootComplete: true,
    currentUser: { id: 1, username: 'test', display_name: 'Test', role: 'admin', workspace_id: 1 },
  })
  render(<Home />)
  await screen.findByRole('option', { name: 'Willow (RS)' })
  expect([tasks().length, agents().length, projects().length]).toEqual([1, 1, 1])
})

it('waits for the new user on an Agents remount and refreshes projects after onboarding', async () => {
  useMissionControl.setState({
    bootComplete: true,
    currentUser: { id: 2, username: 'prior', display_name: 'Prior', role: 'admin', workspace_id: 2 },
  })
  const request = fetch
  let release!: () => void
  const pause = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (path: string, options?: RequestInit) => {
    if (path === '/api/auth/me') await pause
    return request(path, options)
  })
  render(<Home />)
  await act(async () => { await Promise.resolve() })
  expect([...agents(), ...projects(), ...snapshots()]).toEqual([])
  await act(async () => { release() })
  await screen.findByRole('button', { name: 'Willow' })
  expect([agents().length, projects().length, snapshots().length]).toEqual([1, 1, 1])
  act(() => useMissionControl.getState().setShowOnboarding(true))
  await act(async () => { useMissionControl.getState().setShowOnboarding(false) })
  expect(agents()).toEqual(['/api/agents', '/api/agents?limit=1'])
  expect([projects().length, snapshots().length]).toEqual([2, 1])
})

it('does not subscribe as the prior user when authentication fails on remount', async () => {
  history.replaceState(null, '', '/tasks')
  useMissionControl.setState({
    bootComplete: true,
    currentUser: { id: 2, username: 'prior', display_name: 'Prior', role: 'admin', workspace_id: 2 },
  })
  const request = fetch
  vi.stubGlobal('fetch', (path: string, options?: RequestInit) =>
    path === '/api/auth/me' ? Promise.resolve(new Response(null, { status: 503 })) : request(path, options))
  render(<Home />)
  await screen.findByRole('main')
  expect(useMissionControl.getState().currentUser).toBeNull()
  expect([...tasks(), ...agents(), ...projects()]).toEqual([])
})
