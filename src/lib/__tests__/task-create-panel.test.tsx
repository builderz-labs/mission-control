import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../messages/en.json'
import { TaskBoardPanel } from '@/components/panels/task-board-panel'
import { useMissionControl } from '@/store'

vi.mock('next/navigation', () => ({
  useRouter: () => ({}), usePathname: () => '/tasks', useSearchParams: () => new URLSearchParams(),
}))

const projects = ['Alpha', 'Beta'].map((name, i) => ({
  id: i + 1, name, slug: name, ticket_prefix: name, status: 'active',
}))
beforeEach(() => {
  useMissionControl.setState({ currentUser: {
    id: 17, username: 'operator', display_name: 'Operator', role: 'operator', tenant_id: 1, workspace_id: 1,
  } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useMissionControl.setState(useMissionControl.getInitialState())
})

async function openForm(post: (body: { project_id: number }) => Promise<Response>) {
  let tasks: unknown[] = []
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const result = await post(JSON.parse(String(init.body)))
      if (result.ok) tasks = [(await result.clone().json()).task]
      return result
    }
    return Response.json(path === '/api/projects' ? { projects } : path.startsWith('/api/tasks') ? { tasks: tasks.filter((task: any) => !path.includes('?') || path.endsWith('=' + task.project_id)) } : {})
  })
  useMissionControl.setState({ activeProject: projects[1] })
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  fireEvent.click(await screen.findByText(messages.taskBoard.newTask))
  fireEvent.change(screen.getByLabelText(messages.taskBoard.fieldTitle), { target: { value: 'Ship' } })
  return screen.getByRole('dialog').querySelector('form')!
}

it('keeps the filtered project and draft after mention rejection, then submits once and focuses the created card', async () => {
  let finish!: (response: Response) => void
  const post = vi.fn().mockResolvedValueOnce(Response.json({ error: 'Unknown mentions: @missing' }, { status: 400 }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
  const form = await openForm(post)
  expect(form.querySelector('#create-project')).toHaveValue('2')
  const description = screen.getByLabelText(messages.taskBoard.fieldDescription)
  fireEvent.change(description, { target: { value: '@missing' } })
  fireEvent.submit(form)
  expect(await screen.findByRole('alert')).toHaveTextContent('@missing')
  expect(description).toHaveValue('@missing')
  expect(screen.getByLabelText(messages.taskBoard.fieldTitle)).toHaveValue('Ship')
  fireEvent.change(description, { target: { value: '' } })
  fireEvent.submit(form)
  fireEvent.submit(form)
  expect(post).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ project_id: 2 }))
  finish(Response.json({ task: { id: 33, project_id: 2, title: 'Ship', status: 'inbox', priority: 'medium', created_at: 1 } }))
  await waitFor(() => expect(document.activeElement).toHaveAttribute('data-task-id', '33'))
})

it('requires a new project choice after a filter change and drops the draft across tenants', async () => {
  const post = vi.fn()
  const form = await openForm(post)
  act(() => useMissionControl.setState({ activeProject: projects[0] }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/project/i)
  expect(screen.getByLabelText(messages.taskBoard.fieldTitle)).toHaveValue('Ship')
  fireEvent.submit(form)
  expect(post).not.toHaveBeenCalled()
  await act(async () => useMissionControl.setState({ activeTenant: { id: 2, slug: 'two', display_name: 'Two', status: 'active', linux_user: 'test' } }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('offers a read-only refresh after uncertain creation', async () => {
  const post = vi.fn().mockRejectedValue(new Error('offline'))
  const form = await openForm(post)
  fireEvent.submit(form)
  expect(await screen.findByRole('alert')).toHaveTextContent(/confirm/i)
  fireEvent.submit(form)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /check board/i })) })
  expect(post).toHaveBeenCalledOnce()
})

it('keeps the new filter when a submission for the previous project finishes late', async () => {
  let finish!: (response: Response) => void
  const form = await openForm(() => new Promise(resolve => { finish = resolve }))
  fireEvent.submit(form)
  act(() => useMissionControl.setState({ activeProject: projects[0] }))
  await waitFor(() => expect(screen.getAllByRole('combobox')[0]).toHaveValue('1'))
  await act(async () => finish(Response.json({ task: { id: 33, project_id: 2, title: 'Ship', status: 'inbox', priority: 'medium' } })))
  expect(await screen.findByRole('status')).toHaveTextContent(/created.*#33/i)
  expect(screen.getByRole('combobox')).toHaveValue('1')
})

it('switches the board to an explicitly selected destination after title-only creation', async () => {
  const post = vi.fn(async ({ project_id }) => Response.json({
    task: { id: 45, project_id, title: 'Ship', status: 'inbox', priority: 'medium', created_at: 1 },
  }))
  const form = await openForm(post)
  fireEvent.change(form.querySelector('#create-project')!, { target: { value: '1' } })
  fireEvent.submit(form)
  await waitFor(() => expect(document.activeElement).toHaveAttribute('data-task-id', '45'))
  expect(screen.getByRole('combobox')).toHaveValue('1')
  expect(post).toHaveBeenCalledOnce()
})

it('expands secondary board controls and restores disclosure focus on Escape', async () => {
  const form = await openForm(vi.fn())
  fireEvent.keyDown(form, { key: 'Escape' })
  const toggle = screen.getByRole('button', { name: /Task Board.*More/i })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const projectsButton = screen.getByRole('button', { name: messages.taskBoard.projects })
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toContainElement(projectsButton)
  projectsButton.focus()
  toggle.style.display = 'none'
  fireEvent.keyDown(projectsButton, { key: 'Escape' })
  expect(projectsButton).toHaveFocus()
  toggle.style.display = ''
  fireEvent.keyDown(projectsButton, { key: 'Escape' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(toggle).toHaveFocus()
})

it('navigates adjacent lanes by arrow or button without changing task state', async () => {
  const post = vi.fn()
  const form = await openForm(post)
  fireEvent.keyDown(form, { key: 'Escape' })
  const board = screen.getByRole('region', { name: messages.taskBoard.taskBoard })
  board.focus()
  fireEvent.keyDown(board, { key: 'ArrowRight' })
  const inbox = screen.getByRole('heading', { name: messages.taskBoard.colInbox })
  expect(inbox).toHaveFocus()
  fireEvent.keyDown(inbox, { key: 'ArrowLeft' })
  const backlog = screen.getByRole('heading', { name: messages.taskBoard.colBacklog })
  expect(backlog).toHaveFocus()
  const next = screen.getByRole('button', { name: 'Next lane: Inbox' })
  expect(next.tabIndex).toBe(0)
  fireEvent.click(next)
  expect(inbox).toHaveFocus()
  const lane = board.firstElementChild!
  vi.spyOn(lane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 400))
  board.scrollLeft = 320
  board.focus()
  fireEvent.keyDown(board, { key: 'ArrowRight' })
  expect(screen.getByRole('heading', { name: messages.taskBoard.colAssigned })).toHaveFocus()
  expect(post).not.toHaveBeenCalled()
})

it('describes an owner-held card with the entire external blocker', async () => {
  const reason = 'Aegis blocked: Waiting for the park authority to issue the access permit.'
  const task = { id: 14, title: 'Publish north ridge map', status: 'awaiting_owner', priority: 'critical',
    error_message: reason, created_at: 1, updated_at: 1, created_by: 'Editor' }
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/api/tasks' ? { tasks: [task] } : {}))
  render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><TaskBoardPanel /></NextIntlClientProvider>)
  const card = await screen.findByRole('button', { name: /Publish north ridge map/ })
  expect(card).toHaveAccessibleDescription(reason)
  expect(screen.getByText(reason)).not.toHaveClass('line-clamp-3')
})
