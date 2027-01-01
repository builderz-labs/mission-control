import { act, waitFor, cleanup, renderHook, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { useNavigateToPanel } from '@/lib/navigation'
import { HeaderBar } from './header-bar'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'en' }))
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'void' }) }))
vi.mock('@/lib/websocket', () => ({ useWebSocket: () => ({}) }))
const router = vi.hoisted(() => ({ push: vi.fn(), prefetch: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => window.location.pathname }))

const initial = useMissionControl.getState()
afterEach(() => {
  cleanup()
  useMissionControl.setState(initial, true)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  router.push.mockClear()
  window.history.replaceState(null, '', '/')
})

it.each([
  { shortcut: { key: '/' }, modal: true },
  { shortcut: { key: 'k', ctrlKey: true }, modal: true },
  { shortcut: { key: 'k', metaKey: true }, modal: true },
  { shortcut: { key: '/' }, modal: undefined }, // Execution approval overlay
])(
  'keeps command search out of a panel dialog for %j',
  ({ shortcut, modal }) => {
    render(<><HeaderBar /><div role="dialog" aria-modal={modal}><button>Detail</button></div></>)
    const detail = screen.getByRole('button', { name: 'Detail' })
    detail.focus()
    fireEvent.keyDown(detail, shortcut)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(detail).toHaveFocus()
  }
)

it('leaves editors, composition and consumed keys alone', () => {
  render(<><HeaderBar /><input /><textarea /><select /><div contentEditable suppressContentEditableWarning><span>Draft</span></div></>)
  for (const editor of document.querySelectorAll('input, textarea, select, [contenteditable] span')) {
    expect(fireEvent.keyDown(editor, { key: 'k', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(editor, { key: '/' })).toBe(true)
  }
  fireEvent.keyDown(document, { key: '/', isComposing: true })
  fireEvent.keyDown(document, { key: '/', keyCode: 229 })
  fireEvent.keyDown(document, { key: '/', altKey: true })
  document.addEventListener('keydown', event => event.preventDefault(), { once: true })
  fireEvent.keyDown(document, { key: '/' })
  expect(screen.queryByRole('dialog')).toBeNull()
})

// JSDOM has no native modal focus restoration or scrolling.
function setupPalette() {
  const prior = new Map<PropertyKey, PropertyDescriptor | undefined>()
  for (const key of ['showModal', 'close']) prior.set(key, Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, key))
  const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  let opener: HTMLElement
  HTMLDialogElement.prototype.showModal = function () {
    opener = document.activeElement as HTMLElement
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    if (!this.open) return
    this.open = false
    opener.focus()
    this.dispatchEvent(new Event('close'))
  }
  HTMLElement.prototype.scrollIntoView = vi.fn()
  return () => {
    cleanup()
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, key, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, key)
    }
    if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
}

it.each(['desktop', 'mobile'])('keeps focus in %s search and isolates Escape', mode => {
  const restore = setupPalette()
  const outer = vi.fn()
  try {
    render(<div onKeyDown={outer}><HeaderBar /></div>)
    const trigger = mode === 'mobile' ? screen.getByTitle('search') : screen.getByText('jumpToSearch').closest('button')!
    trigger.focus()
    if (mode === 'mobile') fireEvent.click(trigger)
    else fireEvent.keyDown(trigger, { key: 'k', metaKey: true })
    const input = screen.getByRole('combobox')
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'End', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(input).toHaveAttribute('aria-activedescendant', 'mc-command-result-0')
    expect(router.push).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveAttribute('aria-activedescendant', 'mc-command-result-1')
    outer.mockClear()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(outer).not.toHaveBeenCalled()
    act(() => (screen.getByRole('dialog') as HTMLDialogElement).close())
    expect(trigger).toHaveFocus()
  } finally { restore() }
})

it.each(['task', 'agent'])('reveals only the current workspace’s %s even when IDs match', async type => {
  const restore = setupPalette()
  try {
    const user = { id: 1, username: 'operator', display_name: 'Operator', role: 'admin' as const }
    useMissionControl.setState({ currentUser: { ...user, workspace_id: 1 } })
    const response = (title: string) => Response.json({ results: [{ type, id: 7, title }] })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response('Old row')).mockResolvedValueOnce(response('New row')))
    render(<HeaderBar />)
    const search = () => {
      fireEvent.keyDown(document, { key: '/' })
      const input = screen.getByRole('combobox')
      fireEvent.change(input, { target: { value: 'zz' } })
      return input
    }
    search()
    await screen.findByText('Old row')
    act(() => useMissionControl.getState().setCurrentUser({ ...user, workspace_id: 2 }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
    const input = search()
    await screen.findByText('New row')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(router.push).toHaveBeenCalledExactlyOnceWith(`/${type}s?${type}Id=7`, { scroll: false })
  } finally { restore() }
})

it('distinguishes unavailable records from a successful empty search and retries', async () => {
  const restore = setupPalette()
  try {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({ results: [] })))
    render(<HeaderBar />)
    fireEvent.keyDown(document, { key: '/' })
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'zz' } })
    await screen.findByText('searchUnavailable')
    expect(screen.queryByText('noResults')).toBeNull()
    fireEvent.click(screen.getByText('retry'))
    await screen.findByText('noResults')
    expect(input).toHaveFocus()
    expect(screen.queryByText('searchUnavailable')).toBeNull()
  } finally { restore() }
})

it.each(['task', 'agent'])('clears only the %s reveal on same-panel navigation', type => {
  const panel = `${type}s`
  window.history.replaceState(null, '', `/${panel}?filter=open&${type}Id=7`)
  const { result } = renderHook(() => useNavigateToPanel())
  act(() => result.current(panel, 7))
  expect(router.push).not.toHaveBeenCalled()
  act(() => result.current(panel, 8))
  expect(router.push).toHaveBeenLastCalledWith(`/${panel}?filter=open&${type}Id=8`, { scroll: false })
  act(() => result.current(panel))
  expect(router.push).toHaveBeenLastCalledWith(`/${panel}?filter=open`, { scroll: false })
})

it('keeps local commands usable and selected while matching records arrive', async () => {
  const restore = setupPalette()
  try {
    const pending = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(() => pending.promise))
    render(<HeaderBar />)
    fireEvent.keyDown(document, { key: '/' })
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'go' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    pending.resolve(Response.json({ results: [{ type: 'task', id: 8, title: 'Gold' }] }))
    await screen.findByText('Gold')
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    fireEvent.change(input, { target: { value: 'tasks' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(router.push).toHaveBeenLastCalledWith('/tasks', { scroll: false })
  } finally { restore() }
})

it('identifies equal titles by workspace and project and ignores late replies', async () => {
  const restore = setupPalette()
  try {
    useMissionControl.setState({ currentUser: { id: 1, username: 'operator', display_name: 'Operator', role: 'admin', workspace_id: 7 } })
    const pending = Promise.withResolvers<Response>()
    const fetcher = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json({
      workspace_id: 7,
      results: [11, 12].map(id => ({ type: 'task', title: 'Review', id, project_id: id })),
    }))
    vi.stubGlobal('fetch', fetcher)
    render(<HeaderBar />)
    fireEvent.keyDown(document, { key: '/' })
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'old' } })
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: 'review' } })
    await screen.findAllByText('Review')
    await act(async () => pending.resolve(Response.json({ results: [{ type: 'task', title: 'Late', id: 11 }] })))
    expect(screen.queryByText('Late')).toBeNull()
    const rows = screen.getAllByRole('option')
    expect(rows[0]).toHaveTextContent('workspace #7')
    expect(rows[0]).toHaveTextContent('project #11')
    expect(rows[1]).toHaveTextContent('project #12')
    fireEvent.click(rows[1])
    expect(router.push).toHaveBeenLastCalledWith('/tasks?taskId=12', { scroll: false })
  } finally { restore() }
})

it('waits for composition and discards results across batched project changes', async () => {
  const restore = setupPalette()
  try {
    const pending = Promise.withResolvers<Response>()
    const fetcher = vi.fn(() => pending.promise)
    vi.stubGlobal('fetch', fetcher)
    render(<HeaderBar />)
    fireEvent.keyDown(document, { key: '/' })
    const input = screen.getByRole('combobox')
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'tasks' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(router.push).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    act(() => {
      useMissionControl.setState({ activeProject: { id: 2, name: 'Two', status: 'active', slug: 'two', ticket_prefix: 'TW' } })
      useMissionControl.setState({ activeProject: null })
    })
    await act(async () => pending.resolve(Response.json({ results: [{ type: 'task', title: 'Late', id: 2 }] })))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.keyDown(document, { key: '/' })
    expect(screen.queryByText('Late')).toBeNull()
  } finally { restore() }
})

it('rejects a mismatched workspace and retains local commands on partial retry', async () => {
  const restore = setupPalette()
  try {
    const row = { type: 'agent', id: 8, title: 'Another workspace' }
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ workspace_id: 99, results: [row] }))
      .mockResolvedValueOnce(Response.json({ workspace_id: 1, results: [], partial: true })))
    render(<HeaderBar />)
    fireEvent.keyDown(document, { key: '/' })
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'tasks' } })
    await screen.findByText('searchUnavailable')
    expect(screen.queryByText(row.title)).toBeNull()
    fireEvent.click(screen.getByText('retry'))
    await screen.findByText('searchUnavailable')
    expect(screen.queryByText('noResults')).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(router.push).toHaveBeenLastCalledWith('/tasks', { scroll: false })
  } finally { restore() }
})
