// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import Payments from './page'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  gate: vi.fn(),
  history: vi.fn(() => []),
}))
vi.mock('next/headers', () => ({ headers: () => new Headers({ cookie: 'mc-session=fixture' }) }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('hidden') }, redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ trustedProxyUsername: () => null, validateSession: mocks.session }))
vi.mock('@/lib/db', () => ({ getDatabase: () => ({}) }))
vi.mock('@/lib/extensions', () => ({ authorizeExtension: mocks.gate }))
vi.mock('@/lib/payments', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/payments')>(), previewHistory: mocks.history,
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it('requires explicit opt-in, approved admin session and current extension permission before reading', async () => {
  const page = () => Payments({ searchParams: Promise.resolve({}) })
  vi.stubEnv('MC_PAYMENTS_PREVIEW', undefined)
  await expect(page()).rejects.toThrow('hidden')
  expect(mocks.session).not.toHaveBeenCalled()
  vi.stubEnv('MC_PAYMENTS_PREVIEW', '1')
  for (const user of [null, { role: 'operator', is_approved: 1 }, { role: 'admin', is_approved: 0 }]) {
    mocks.session.mockReturnValue(user)
    await expect(page()).rejects.toThrow('hidden')
  }
  expect(mocks.gate).not.toHaveBeenCalled()
  mocks.session.mockReturnValue({ id: 8, workspace_id: 2, role: 'admin', is_approved: 1 })
  mocks.gate.mockReturnValue(false)
  await expect(page()).rejects.toThrow('hidden')
  expect(mocks.history).not.toHaveBeenCalled()
  mocks.gate.mockReturnValue(true)
  expect(renderToStaticMarkup(await page())).toContain('Approve 0.25 USDC as buyer')
  expect(mocks.gate).toHaveBeenCalledWith({}, { actorId: 8, workspaceId: 2 }, 'payments.preview')
})
