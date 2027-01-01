import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import LocalProviders from './page'
import { runtimeFixture } from './runtime-fixture.test-data'

const browser = { mine: 1, pending: 0, id: 'fixture', task: 41, username: 'phone', expires: Date.now() + 3600000 }
const snapshot = {
  checkedAt: Date.now(), host: 'fixture-host', admin: false, devices: [browser],
  snapshot: { id: 41, status: 'in_progress', updated_at: 1700000000 },
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('distinguishes an uncertain receipt from completion and clears it after revocation', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...snapshot, receipt: { state: 'unconfirmed', updated_at: 1700000000 } }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, devices: [], snapshot: null, receipt: null }))
  vi.stubGlobal('fetch', fetcher)
  render(<LocalProviders />)
  expect(await screen.findByText(/Delivery is uncertain/)).toBeVisible()
  act(() => { window.dispatchEvent(new Event('offline')) })
  expect(screen.getByText(/last confirmed/)).toBeVisible()
  act(() => { window.dispatchEvent(new Event('online')) })
  await screen.findByLabelText('Task number')
  expect(screen.queryByText(/Last host receipt/)).toBeNull()
  expect(fetcher.mock.calls.every(([, options]) => !options.method || options.method === 'GET')).toBe(true)
})

it('inspects six runtime choices and previews an exact route without saving or approving', async () => {
  const { state, providers } = runtimeFixture()
  const requests: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    if (!init.body) return Response.json(state)
    const body = JSON.parse(String(init.body))
    requests.push(body)
    return Response.json({ ...state, devices: undefined, providers, route: body.action === 'preview'
      ? { runtime_type: body.provider, config: { dispatchModel: body.model, dispatchEffort: body.effort } } : null })
  }))
  render(<LocalProviders />)
  expect(await screen.findByText(/1 task awaits/)).toBeVisible()
  expect(screen.getByText('Registered agents · 2')).toBeVisible()
  expect(requests).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Scan host' }))
  await screen.findByLabelText('Model')
  fireEvent.click(screen.getByRole('button', { name: /Codex CLI/ }))
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'codex/fixture-model' } })
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview route' }))
  expect(await screen.findByText(/No settings changed/)).toBeVisible()
  for (const name of ['OpenCode', 'Hermes Agent', 'OpenClaw', 'Local models']) {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }))
    expect(screen.queryByText(/No settings changed/)).toBeNull()
    if (name === 'OpenCode' || name === 'Hermes Agent') expect(screen.queryByLabelText('Model')).toBeNull()
    else expect(screen.queryByLabelText('Effort')).toBeNull()
  }
  expect(requests).toEqual([{ action: 'scan', host: state.host, account: state.account }, { action: 'preview', provider: 'codex', host: state.host,
    account: state.account, model: 'codex/fixture-model', effort: 'high' }])
})

it('closes and reopens the viewer 20 times with only reads, including an offline interval', async () => {
  const fetcher = vi.fn(async () => Response.json(snapshot))
  vi.stubGlobal('fetch', fetcher)
  for (let cycle = 0; cycle < 20; cycle++) {
    if (cycle === 10) fetcher.mockRejectedValueOnce(new Error('offline'))
    const view = render(<LocalProviders />)
    if (cycle === 10) {
      await screen.findByText(/Host connection lost/)
      fireEvent(window, new Event('online'))
    }
    await screen.findByText(/CLI execution remains unconfirmed/)
    view.unmount()
  }
  expect(fetcher).toHaveBeenCalledTimes(21)
  for (const call of fetcher.mock.calls as unknown as [string, RequestInit][]) {
    expect(call[0]).toBe('/api/local-providers')
    expect(call[1].method ?? 'GET').toBe('GET')
    expect(call[1].body).toBeUndefined()
  }
})

it('shows uncertain revocation until a fresh read and never repeats the POST', async () => {
  const fetcher = vi.fn(async () => Response.json(snapshot))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ ...snapshot, devices: [], snapshot: null }))
  vi.stubGlobal('fetch', fetcher)
  render(<LocalProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke access' }))
  await screen.findByText(/Host connection lost/)
  expect(screen.getByText(/Revocation pending/)).toBeVisible()
  expect(screen.queryByText(/in_progress/)).toBeNull()
  fireEvent(window, new Event('online'))
  const task = await screen.findByLabelText('Task number')
  expect(task).toHaveAttribute('inputmode', 'numeric')
  task.focus()
  expect(task).toHaveFocus()
  expect(screen.queryByText(/Revocation pending/)).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(fetcher).toHaveBeenNthCalledWith(2, '/api/local-providers', expect.objectContaining({ method: 'POST' }))
})

it('marks stale evidence on disconnect and blocks mutations until refreshed', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(snapshot)))
  render(<LocalProviders />)
  const revoke = await screen.findByRole('button', { name: 'Revoke access' })
  await waitFor(() => expect(revoke).toBeEnabled())
  act(() => { window.dispatchEvent(new Event('offline')) })
  expect(screen.getByText(/last confirmed/)).toBeVisible()
  expect(revoke).toBeDisabled()
  expect(screen.queryByText(/phone · Task/)).toBeNull()
  expect(screen.queryByText(/in_progress/)).toBeNull()
})

it('ignores a superseded grant response after reconnect without issuing a mutation', async () => {
  let finish!: (response: Response) => void
  const fetcher = vi.fn()
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, devices: [], snapshot: null }))
  vi.stubGlobal('fetch', fetcher)
  render(<LocalProviders />)
  fireEvent(window, new Event('offline'))
  fireEvent(window, new Event('online'))
  await screen.findByLabelText('Task number')
  await act(async () => finish(Response.json(snapshot)))
  expect(screen.queryByText(/phone · Task/)).toBeNull()
  expect(screen.getByLabelText('Task number')).toBeEnabled()
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher.mock.calls.every(([, options]) => !options.method || options.method === 'GET')).toBe(true)
})
