import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { apiFetch } from '@/lib/api-client'
import { NavRail } from './nav-rail'

vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => ns === 'standup' ? `standup.${key}` : key,
}))
vi.mock('@/lib/navigation', () => ({
  useNavigateToPanel: () => vi.fn(),
  usePrefetchPanel: () => vi.fn(),
}))
vi.mock('@/lib/api-client', () => ({
  apiFetch: vi.fn(async () => ({ tenants: [], users: [], projects: [] })),
}))

const defaultState = useMissionControl.getState()
const tenantA = { id: 11, display_name: 'Alpha', linux_user: 'alpha', slug: 'alpha', status: 'active' }
const tenantB = { id: 12, display_name: 'Bravo', linux_user: 'bravo', slug: 'bravo', status: 'active' }

beforeEach(() => {
  vi.clearAllMocks()
  useMissionControl.setState({
    ...defaultState,
    currentUser: { id: 1, username: 'operator', display_name: 'Operator', role: 'admin' },
    activeTenant: tenantA,
    activeProject: { id: 41, name: 'Selected project', slug: 'selected', ticket_prefix: 'QA', status: 'active' },
    projects: [{ id: 41, name: 'Selected project', slug: 'selected', ticket_prefix: 'QA', status: 'active' }],
    dashboardMode: 'full',
    interfaceMode: 'full',
    sidebarExpanded: true,
    collapsedGroups: [],
  })
})

afterEach(() => {
  cleanup()
  useMissionControl.setState(defaultState, true)
})

describe('NavRail request lifecycle', () => {
  it('leaves reads to the shell subscription across tenant changes', async () => {
    await act(async () => { render(<NavRail projectsManaged />) })
    const reads = () => vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')
    expect(reads()).toHaveLength(0)
    act(() => useMissionControl.getState().setActiveTenant(tenantB))
    act(() => useMissionControl.getState().setActiveTenant(tenantA))
    expect(reads()).toHaveLength(0)
    expect(useMissionControl.getState().activeProject).toBeNull()
  })

  it('fetches projects once on an admin mount and does not refetch on unrelated updates', async () => {
    render(<NavRail />)
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(
      '/api/projects',
      expect.objectContaining({ cache: 'no-store' }),
    ))
    expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')).toHaveLength(1)

    act(() => useMissionControl.getState().setActiveTab('tasks'))
    act(() => useMissionControl.getState().setInterfaceMode('essential'))
    expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')).toHaveLength(1)
  })

  it('clears project scope and refetches exactly once when the tenant changes', async () => {
    render(<NavRail />)
    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')).toHaveLength(1))

    act(() => useMissionControl.getState().setActiveTenant(tenantB))

    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')).toHaveLength(2))
    expect(useMissionControl.getState().activeProject).toBeNull()
  })

  it('starts project loading when an existing non-admin user becomes an admin', async () => {
    useMissionControl.setState({ currentUser: { id: 1, username: 'operator', display_name: 'Operator', role: 'viewer' } })
    render(<NavRail />)
    expect(apiFetch).not.toHaveBeenCalled()
    expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')).toHaveLength(0)

    act(() => useMissionControl.getState().setCurrentUser({ id: 1, username: 'operator', display_name: 'Operator', role: 'admin' }))

    await waitFor(() => expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/projects')).toHaveLength(1))
  })
})

describe('NavRail modal keyboard boundary', () => {
  it('does not toggle the sidebar while an aria-modal dialog is open', async () => {
    await act(async () => { render(<NavRail />) })
    const expanded = screen.getByRole('button', { name: 'collapseSidebar' })
    expect(expanded).toHaveAttribute('aria-expanded', 'true')

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)

    fireEvent.keyDown(document, { key: '[' })
    expect(expanded).toHaveAttribute('aria-expanded', 'true')

    dialog.removeAttribute('aria-modal') // Execution approval overlay
    fireEvent.keyDown(document, { key: '[' })
    expect(expanded).toHaveAttribute('aria-expanded', 'true')

    dialog.remove()
    fireEvent.keyDown(document, { key: '[' })
    expect(screen.getByRole('button', { name: 'expandSidebar' })).toHaveAttribute('aria-expanded', 'false')
  })
})

it('keeps Daily Standup browsable in full mode without exposing gateway-only panels locally', () => {
  useMissionControl.setState({ dashboardMode: 'local', activeTab: 'standup' })
  render(<NavRail />)
  expect(screen.getByRole('button', { name: 'standup.title', current: 'page' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'channels' })).toBeNull()
  act(() => useMissionControl.getState().setInterfaceMode('essential'))
  expect(screen.queryByRole('button', { name: 'standup.title' })).toBeNull()
})

it('keeps the home and work shortcuts prominent and secondary tools browsable', () => {
  useMissionControl.setState({ activeTab: 'chat' })
  render(<NavRail />)
  const [sidebar, bar] = screen.getAllByRole('navigation', { name: 'Main navigation' })
  const shortcuts = ['overview', 'tasks', 'chat', 'missions', 'agents']
  expect(within(bar).getAllByRole('button').map(button => button.textContent)).toEqual([...shortcuts, 'more'])
  for (const nav of [bar, sidebar]) {
    expect(within(nav).getByRole('button', { name: 'tasks' })).toHaveAttribute('aria-description', 'Kanban')
  }
  expect(within(bar).getByRole('button', { current: 'page' })).toHaveTextContent('chat')
  for (const name of [...shortcuts, 'activity', 'logs', 'settings', 'memory', 'channels', 'performance', 'runtimes']) {
    expect(within(sidebar).getByRole('button', { name })).toBeVisible()
  }
  act(() => useMissionControl.getState().setInterfaceMode('essential'))
  expect(within(sidebar).getByRole('button', { name: 'activity' })).toBeVisible()
  for (const name of ['memory', 'missions', 'performance', 'runtimes']) {
    expect(within(sidebar).queryByRole('button', { name })).toBeNull()
  }
})
