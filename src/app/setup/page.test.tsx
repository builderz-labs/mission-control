import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { navigateWithFullReload } from '@/lib/full-page-navigation'
import SetupPage from './page'

vi.mock('@/lib/db', () => ({ needsFirstTimeSetup: () => true, logAuditEvent: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  createUser: () => { throw new Error('synthetic write failure') },
  createSession: vi.fn(),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/lib/full-page-navigation', () => ({ navigateWithFullReload: vi.fn() }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next-intl', () => {
  const translate = (key: string) => key
  return { useTranslations: () => translate, useLocale: () => 'en' }
})

const request = vi.fn<typeof fetch>()
const status = (needsSetup: boolean) => Response.json({ needsSetup })

beforeEach(() => {
  vi.useFakeTimers()
  request.mockReset().mockResolvedValueOnce(status(true))
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function ready() {
  await act(async () => { render(<SetupPage />) })
  for (const label of ['password', 'confirmPassword']) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'synthetic-only' } })
  }
  return screen.getByRole('button', { name: 'createAdminAccount' }).closest('form')!
}

it('starts exactly one POST on activation and reloads immediately after success', async () => {
  let complete!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const form = await ready()
  act(() => { fireEvent.submit(form); fireEvent.submit(form) })
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST'])
  expect(screen.getByRole('status')).toHaveTextContent('creatingAdmin')
  expect(navigateWithFullReload).not.toHaveBeenCalled()
  await act(async () => { complete(Response.json({ user: { id: 1 } })) })
  expect(navigateWithFullReload).toHaveBeenCalledExactlyOnceWith('/')
})

it('preserves inputs on a rejected request and waits for explicit correction', async () => {
  request.mockResolvedValueOnce(Response.json({ error: 'Invalid input' }, { status: 400 }))
  const form = await ready()
  await act(async () => { fireEvent.submit(form) })
  expect(screen.getByRole('alert')).toHaveTextContent('Invalid input')
  expect(screen.getByLabelText('password')).toHaveValue('synthetic-only')
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce(Response.json({ user: { id: 1 } }))
  fireEvent.change(screen.getByLabelText('username'), { target: { value: 'corrected' } })
  await act(async () => { fireEvent.click(screen.getByRole('button')) })
  expect(navigateWithFullReload).toHaveBeenCalledExactlyOnceWith('/')
})

it('reconciles an uncertain POST with a status read without replaying it', async () => {
  request.mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce(status(false))
  const form = await ready()
  await act(async () => { fireEvent.submit(form) })
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  expect(navigateWithFullReload).toHaveBeenCalledExactlyOnceWith('/login')
})

it.each([403, 409, 500])('checks setup status after HTTP %i without resubmitting', async code => {
  request.mockResolvedValueOnce(Response.json({}, { status: code })).mockResolvedValueOnce(status(false))
  const form = await ready()
  await act(async () => { fireEvent.submit(form) })
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  expect(navigateWithFullReload).toHaveBeenCalledExactlyOnceWith('/login')
})

it('only checks status if the first GET beats a late POST commit', async () => {
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(status(true))
  const form = await ready()
  await act(async () => { fireEvent.submit(form) })
  expect(screen.getByRole('alert')).toHaveTextContent('setupUnconfirmed')
  expect(screen.queryByLabelText('password')).toBeNull()
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  expect(navigateWithFullReload).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(status(false))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'checkSetupStatus' })) })
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET', 'GET'])
  expect(navigateWithFullReload).toHaveBeenCalledExactlyOnceWith('/login')
})

it('allows an explicit retry after a completed server failure and confirmed empty setup', async () => {
  const { POST } = await import('@/app/api/setup/route')
  request.mockImplementationOnce((_, options) => POST(new Request('https://fixture.invalid/api/setup', options)))
    .mockResolvedValueOnce(status(true))
  const form = await ready()
  await act(async () => { fireEvent.submit(form) })
  expect(screen.getByRole('alert')).toHaveTextContent('setupFailed')
  expect(screen.getByLabelText('password')).toHaveValue('synthetic-only')
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
  request.mockResolvedValueOnce(Response.json({ user: { id: 1 } }))
  await act(async () => { fireEvent.click(screen.getByRole('button')) })
  expect(navigateWithFullReload).toHaveBeenCalledExactlyOnceWith('/')
})

it('keeps status-only recovery for a gateway failure with an unrelated attempt ID', async () => {
  request.mockResolvedValueOnce(Response.json({ failedSetupAttempt: 'unrelated' }, { status: 500 }))
    .mockResolvedValueOnce(status(true))
  const form = await ready()
  await act(async () => { fireEvent.submit(form) })
  expect(screen.getByRole('alert')).toHaveTextContent('setupUnconfirmed')
  expect(screen.queryByLabelText('password')).toBeNull()
  expect(request.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['GET', 'POST', 'GET'])
})
