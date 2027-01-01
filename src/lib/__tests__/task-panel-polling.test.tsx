import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../messages/en.json'
import { TaskBoardPanel, TaskDetailModal } from '@/components/panels/task-board-panel'
import { useMissionControl } from '@/store'

const params = new URLSearchParams()
const navigate = vi.fn((href: string) => {
  const url = new URL(href, 'http://fixture')
  if (!url.searchParams.has('taskId')) params.delete('taskId')
})
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navigate, replace: navigate }), usePathname: () => '/tasks', useSearchParams: () => params,
}))

function fixture() {
  const paths: string[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    paths.push(path)
    return Response.json(path === '/api/projects'
      ? { projects: [{ id: 8, name: 'Research', ticket_prefix: 'RS' }] }
      : {})
  })
  return (url: string) => paths.filter(path => path === url).length
}

function changeTenant() {
  act(() => useMissionControl.setState({
    activeTenant: { id: 2, slug: 'two', display_name: 'Two', status: 'active', linux_user: 'test' },
  }))
}

afterEach(() => {
  cleanup()
  params.delete('taskId')
  params.delete('view')
  vi.unstubAllGlobals()
  useMissionControl.setState(useMissionControl.getInitialState())
})

it('loads once, then refreshes on project, tenant and manual changes even with SSE', async () => {
  const reads = fixture()
  useMissionControl.setState({ dashboardMode: 'full', connection: { ...useMissionControl.getState().connection, sseConnected: true } })
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  const select = await screen.findByRole('combobox')
  expect(reads('/api/tasks')).toBe(1)
  expect(reads('/api/agents')).toBe(1)
  expect(reads('/api/projects')).toBe(1)
  fireEvent.change(select, { target: { value: '8' } })
  const filtered = '/api/tasks?project_id=8'
  await waitFor(() => expect(reads(filtered)).toBe(1))
  changeTenant()
  await waitFor(() => expect(reads(filtered)).toBe(2))
  fireEvent.click(screen.getByTitle(messages.taskBoard.refresh))
  await waitFor(() => expect(reads(filtered)).toBe(3))
})

it('loads comments once and refreshes on task identity, tenant and visibility changes', async () => {
  const reads = fixture()
  const modal = (id: number) => (
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <TaskDetailModal task={{ id, title: 'Review', status: 'review', priority: 'high', created_at: 1, updated_at: 1, created_by: 'test' }}
        agents={[]} projects={[]} onClose={vi.fn()} onUpdate={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />
    </NextIntlClientProvider>
  )
  const view = render(modal(1))
  await waitFor(() => expect(reads('/api/tasks/1/comments')).toBe(1))
  view.rerender(modal(2))
  await waitFor(() => expect(reads('/api/tasks/2/comments')).toBe(1))
  changeTenant()
  await waitFor(() => expect(reads('/api/tasks/2/comments')).toBe(2))
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(reads('/api/tasks/2/comments')).toBe(3))
})

it('resolves a deep link against fresh scope rows and restores card focus on close', async () => {
  params.set('taskId', '7')
  params.set('view', 'board')
  const task = { id: 7, title: 'Current', status: 'review' as const, priority: 'high' as const, created_at: 1, updated_at: 1, created_by: 'test' }
  const stale = { ...task, title: 'Old scope' }
  useMissionControl.setState({ tasks: [stale], selectedTask: stale })
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/api/tasks' ? { tasks: [task] } : {}))
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  const dialog = await screen.findByRole('dialog')
  expect(dialog).toHaveTextContent('Current')
  expect(dialog).not.toHaveTextContent('Old scope')
  expect(dialog).toContainElement(document.activeElement as HTMLElement)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(navigate).toHaveBeenCalledWith('/tasks?view=board')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByRole('button', { name: /Current, high priority/ })).toHaveFocus()
})

it('uses an authorized item outside the first page and drops it when the tenant changes', async () => {
  params.set('taskId', '8')
  let missing = false
  let title = 'Older result'
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/tasks/8') return missing ? Response.json({}, { status: 404 }) : Response.json({
      task: { id: 8, title, status: 'review', priority: 'high', created_at: 1, updated_at: 1, created_by: 'test' },
    })
    return Response.json({})
  })
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  expect(await screen.findByRole('dialog')).toHaveTextContent('Older result')
  title = 'Updated result'
  const dialog = screen.getByRole('dialog')
  fireEvent.click(screen.getByTitle(messages.taskBoard.refresh))
  await waitFor(() => expect(dialog).toHaveTextContent(title))
  missing = true
  changeTenant()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(await screen.findByRole('alert')).toHaveTextContent(/not found/i)
  expect(screen.queryByText('Older result')).toBeNull()
})

it('distinguishes a filtered task without opening its dialog', async () => {
  params.set('taskId', '8')
  useMissionControl.setState({ activeProject: { id: 3, name: 'Selected', ticket_prefix: 'SEL' } as NonNullable<ReturnType<typeof useMissionControl.getState>['activeProject']> })
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/api/tasks/8'
    ? { task: { id: 8, project_id: 4, title: 'Other project' } } : {}))
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  expect(await screen.findByRole('alert')).toHaveTextContent(/filter/i)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('Other project')).toBeNull()
})

it('mounts a deep-linked virtual card with its list position and offers the complete loaded board', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  params.set('taskId', '377')
  const tasks = Array.from({ length: 1000 }, (_, index) => ({
    id: index + 1, title: `Card ${index + 1}`, status: index < 500 ? 'backlog' : 'inbox',
    priority: 'medium', created_at: 1, updated_at: 1, created_by: 'test',
  }))
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/api/tasks' ? { tasks } : {}))
  const { container } = render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  expect(await screen.findByRole('dialog')).toHaveTextContent('Card 377')
  const mounted = () => container.querySelectorAll('[data-task-id]').length
  expect(mounted()).toBeLessThan(50)
  const item = container.querySelector('[data-task-row="377"]')
  expect(item).toHaveAttribute('role', 'listitem')
  expect(item).toHaveAttribute('aria-posinset', '377')
  expect(item).toHaveAttribute('aria-setsize', '500')
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(screen.getByText('Show all loaded cards'))
  expect(mounted()).toBe(1000)
  fireEvent.click(screen.getByText('Show all loaded cards'))
  expect(mounted()).toBeLessThan(50)
})
