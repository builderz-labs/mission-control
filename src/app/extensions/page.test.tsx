import { fireEvent, render, screen, within } from '@testing-library/react'
import Database from 'better-sqlite3'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { GET, POST } from '@/app/api/extensions/route'
import { authorizeExtension } from '@/lib/extensions'
import { extensionMigration } from '@/lib/extensions/migration'
import ExtensionsPage from './page'

const db = new Database(':memory:')
vi.mock('@/lib/auth', () => ({ requireRole: () => ({
  user: { id: 11, workspace_id: 1, tenant_id: 10, sessionId: 7, role: 'admin', is_approved: 1 },
}) }))
vi.mock('@/lib/db', () => ({ getDatabase: () => db }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
afterAll(() => { db.close() })

it('pins, grants and revokes through the page, API and workspace store', async () => {
  db.exec(`CREATE TABLE workspaces(id INTEGER PRIMARY KEY, tenant_id INTEGER);
    INSERT INTO workspaces VALUES(1,10);
    CREATE TABLE users(id INTEGER PRIMARY KEY,workspace_id INTEGER,role TEXT,is_approved INTEGER);
    INSERT INTO users VALUES(11,1,'admin',1);`)
  extensionMigration.up(db)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    headers.set('sec-fetch-site', 'same-origin')
    const request = new Request(new URL(path, 'http://localhost'), { ...init, headers, signal: undefined })
    return init.method === 'POST' ? POST(request) : GET(request)
  })
  vi.stubEnv('MC_PAYMENTS_PREVIEW', undefined)
  render(<ExtensionsPage />)
  const panel = within(await screen.findByRole('region', { name: 'Payments' }))
  const permitted = () => authorizeExtension(db, { actorId: 11, workspaceId: 1 }, 'payments.preview')
  expect(permitted()).toBe(false)
  fireEvent.click(panel.getByRole('button', { name: 'Pin 1.1.0' }))
  fireEvent.click(await panel.findByRole('button', { name: 'Grant and enable' }))
  await panel.findByText('Payment preview is disabled on this server.')
  expect(panel.queryByRole('link')).toBeNull()
  fireEvent.click(panel.getByRole('button', { name: 'Disable' }))
  const enable = await panel.findByRole('button', { name: 'Enable' })
  expect(permitted()).toBe(false)
  vi.stubEnv('MC_PAYMENTS_PREVIEW', '1')
  fireEvent.click(enable)
  expect((await panel.findByRole('link')).getAttribute('href')).toBe('/payments')
  const revoke = panel.getByRole('button', { name: 'Revoke permission' })
  expect(permitted()).toBe(true)
  fireEvent.click(revoke)
  await panel.findByText('Off · no access')
  expect(panel.queryByRole('link')).toBeNull()
  const security = within(screen.getByRole('region', { name: 'Agent Security' }))
  expect(security.queryByRole('link')).toBeNull()
  fireEvent.click(security.getByRole('button', { name: 'Pin 1.1.0' }))
  fireEvent.click(await security.findByRole('button', { name: 'Grant and enable' }))
  expect((await security.findByRole('link')).getAttribute('href')).toBe('/agent-security')
  fireEvent.click(security.getByRole('button', { name: 'Revoke permission' }))
  await security.findByText('Off · no access')
  expect(security.queryByRole('link')).toBeNull()
  db.exec("UPDATE users SET is_approved=0 WHERE id=11")
  fireEvent(document, new Event('visibilitychange'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in as a workspace administrator.')
  expect(screen.queryByRole('region', { name: 'Payments' })).toBeNull()
  expect(permitted()).toBe(false)
})

it('removes grants when a visible session loses workspace approval', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ workspaceId: 1, items: [], events: [], paymentsPreview: false }))
    .mockResolvedValueOnce(Response.json({ error: 'Denied' }, { status: 403 }))
  vi.stubGlobal('fetch', request)
  render(<ExtensionsPage />)
  expect(await screen.findByText('Workspace 1')).toBeVisible()
  fireEvent(window, new Event('mc:scope-confirmed'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in as a workspace administrator.')
  expect(screen.queryByText('Workspace 1')).toBeNull()
})
