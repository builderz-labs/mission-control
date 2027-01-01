import { SessionPortal } from './session-portal'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { SessionBoundary } from './session-boundary'

const route = vi.hoisted(() => ({ path: '/tasks' }))
vi.mock('next/navigation', () => ({ usePathname: () => route.path }))

const original = useMissionControl.getState()
const user = {
  id: 21, username: 'operator', display_name: 'Operator', role: 'admin' as const,
  workspace_id: 7, tenant_id: 3, approved: true, sessionRevision: 'first',
}
const request = vi.fn()
function view() {
  return <SessionBoundary basePath="/control">
    <main data-session-revision={route.path === '/tasks' ? undefined : 'first'} data-review="current" data-report-access="required">
      <button>Review private task</button><input aria-label="Board filter" />
    </main>
  </SessionBoundary>
}
beforeEach(() => {
  route.path = '/tasks'
  vi.useFakeTimers()
  request.mockReset().mockImplementation(async () => Response.json({ user }))
  vi.stubGlobal('fetch', request)
  useMissionControl.setState({ currentUser: user })
})
afterEach(() => {
  cleanup()
  useMissionControl.setState(original)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('preserves Kanban draft and keyboard focus on an unchanged session without a second boot read', async () => {
  render(view())
  expect(request).not.toHaveBeenCalled()
  const input = screen.getByLabelText('Board filter')
  fireEvent.change(input, { target: { value: 'release' } })
  input.focus()
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith('/control/api/auth/me', expect.objectContaining({ cache: 'no-store' }))
  expect(input).toHaveFocus()
  expect(input).toHaveValue('release')
})

it.each([{ id: 22 }, { workspace_id: 8 }, { tenant_id: 4 }, { role: 'viewer' },
  { approved: false }, { sessionRevision: 'second' }])('drops visible controls on scope change %o', async delta => {
  request.mockResolvedValueOnce(Response.json({ user: { ...user, ...delta } }))
  render(view())
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(screen.queryByText('Review private task')).toBeNull()
  expect(useMissionControl.getState().currentUser).toBeNull()
  expect(screen.getByRole('button', { name: /Reload/ })).toBeVisible()
})

it.each(['mc:logout', 'mc:auth-expired', 'storage'])('ignores a late success after %s', async event => {
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  render(view())
  fireEvent(window, new Event('focus'))
  fireEvent(window, event === 'storage' ? new StorageEvent(event, { key: 'mc-session-change' }) : new Event(event))
  expect(request.mock.calls[0][1].signal.aborted).toBe(true)
  await act(async () => finish(Response.json({ user })))
  expect(screen.queryByText('Review private task')).toBeNull()
})

it('requires a new check on reconnect and discards an earlier response', async () => {
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  render(view())
  fireEvent(window, new Event('focus'))
  fireEvent(window, new Event('offline'))
  expect(screen.getByText('Review private task')).not.toBeVisible()
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(screen.getByText('Review private task')).toBeVisible()
  await act(async () => finish(Response.json({ user: null }, { status: 401 })))
  expect(screen.getByText('Review private task')).toBeVisible()
})

it.each(['/payments', '/agent-security', '/coordination-pilot'])('retires a revoked %s snapshot', async path => {
  route.path = path
  let revoked = false
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/api/auth/me')) return Response.json({ user })
    if (url.endsWith('/review')) return new Response(null, { headers: { 'X-MC-Review': revoked ? 'new' : 'current' } })
    return Response.json({ paymentsPreview: true, items: [{ id: path.slice(1), enabled: !revoked, granted: !revoked }] })
  })
  await act(async () => { render(view()) })
  expect(screen.getByText('Review private task')).toBeVisible()
  revoked = true
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(screen.queryByText('Review private task')).toBeNull()
})

it('rejects a cached page for a different session before exposing controls', async () => {
  route.path = '/payments'
  request.mockResolvedValueOnce(Response.json({ user: { ...user, sessionRevision: 'other' } }))
  await act(async () => { render(view()) })
  expect(screen.queryByText('Review private task')).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
})

it('closes the old workspace immediately when the store changes mid-read', async () => {
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  render(view())
  fireEvent(window, new Event('focus'))
  act(() => useMissionControl.getState().setCurrentUser({ ...user, workspace_id: 8 }))
  expect(screen.queryByText('Review private task')).toBeNull()
  await act(async () => finish(Response.json({ user })))
  expect(screen.queryByText('Review private task')).toBeNull()
})

it.each(['visibility', 'bfcache'])('restores the same board control only after %s confirmation', async mode => {
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  render(view())
  const input = screen.getByLabelText('Board filter')
  fireEvent.change(input, { target: { value: 'priority' } })
  input.focus()
  const hidden = vi.spyOn(document, 'hidden', 'get')
  try {
    if (mode === 'visibility') {
      hidden.mockReturnValue(true)
      fireEvent(document, new Event('visibilitychange'))
    } else fireEvent(window, new Event('pagehide'))
    expect(input).not.toBeVisible()
    input.blur() // Simulate native focus loss when an ancestor is hidden.
    hidden.mockReturnValue(false)
    if (mode === 'visibility') fireEvent(document, new Event('visibilitychange'))
    else fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }))
    expect(input).not.toHaveFocus()
    expect(input).not.toBeVisible()
    await act(async () => finish(Response.json({ user })))
    expect(input).toHaveFocus()
    expect(input).toHaveValue('priority')
  } finally { hidden.mockRestore() }
})

it('keeps portal dialogs inert while checking and removes them on revocation', async () => {
  const action = vi.fn()
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  render(<SessionBoundary basePath="/control">
    <SessionPortal><button onClick={action}>Install skill</button></SessionPortal>
    <SessionPortal><button onClick={action}>Finish onboarding</button></SessionPortal>
  </SessionBoundary>)
  const install = screen.getByRole('button', { name: 'Install skill' })
  const setup = screen.getByRole('button', { name: 'Finish onboarding' })
  install.focus()
  fireEvent(window, new Event('pagehide'))
  install.blur()
  fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }))
  for (const control of [install, setup]) {
    expect(control).not.toBeVisible()
    expect(control.closest('[inert]')).not.toBeNull()
    fireEvent.click(control)
  }
  expect(action).not.toHaveBeenCalled()
  await act(async () => finish(Response.json({ user: { ...user, approved: false } })))
  expect(install).not.toBeInTheDocument()
  expect(setup).not.toBeInTheDocument()
  expect(install).not.toHaveFocus()
})

it('checks a local pilot under the base path despite offline hints and recovers after HEAD 503', async () => {
  route.path = '/control/coordination-pilot'
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  try {
    request.mockResolvedValueOnce(Response.json({ user }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ user }))
      .mockResolvedValueOnce(new Response(null, { headers: { 'X-MC-Review': 'current' } }))
    await act(async () => { render(view()) })
    expect(request).toHaveBeenNthCalledWith(2, '/control/coordination-pilot/review',
      expect.objectContaining({ method: 'HEAD', cache: 'no-store' }))
    expect(screen.getByText('Review private task')).not.toBeVisible()
    expect(useMissionControl.getState().currentUser).toEqual(user)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Retry/ })) })
    expect(screen.getByText('Review private task')).toBeVisible()
    expect(request).toHaveBeenCalledTimes(4)
  } finally { online.mockRestore() }
})

it('aborts a timed out check, retries and ignores the superseded response', async () => {
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  render(view())
  fireEvent(window, new Event('focus'))
  await act(() => vi.advanceTimersByTimeAsync(10_000))
  expect(request.mock.calls[0][1].signal.aborted).toBe(true)
  expect(screen.getByText('Review private task')).not.toBeVisible()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Retry/ })) })
  await act(async () => finish(Response.json({ user: { ...user, id: 99 } })))
  expect(screen.getByText('Review private task')).toBeVisible()
  expect(useMissionControl.getState().currentUser).toEqual(user)
})

it('uses only the corroborated page grant for a matching proxy and cookie', async () => {
  route.path = '/payments'
  request.mockResolvedValueOnce(Response.json({ user, pageAllowed: true }))
    .mockResolvedValueOnce(Response.json({ user, pageAllowed: false }))
  await act(async () => { render(view()) })
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith('/control/api/auth/me',
    expect.objectContaining({ headers: { Accept: 'application/json', 'X-MC-Page': 'payments' } }))
  expect(screen.getByText('Review private task')).toBeVisible()
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(screen.queryByText('Review private task')).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})
