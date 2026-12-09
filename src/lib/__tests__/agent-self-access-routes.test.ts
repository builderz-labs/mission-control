import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const requireRoleMock = vi.fn()
const stmt = { get: vi.fn(() => undefined), all: vi.fn(() => []), run: vi.fn() }

vi.mock('@/lib/auth', () => ({ requireRole: requireRoleMock }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/db', () => ({
  getDatabase: vi.fn(() => ({ prepare: vi.fn(() => stmt), transaction: (fn: any) => fn })),
  db_helpers: { logActivity: vi.fn() },
  logAuditEvent: vi.fn(),
}))
vi.mock('@/lib/workspace-isolation', () => ({
  denyUnscopedResourceForStrictWorkspace: vi.fn(() => null),
  getWorkspaceIsolation: vi.fn(() => 'shared'),
}))

const agentKeyUser = { id: 1, username: 'agent-a', role: 'operator', agent_name: 'agent-a', agent_id: 42, workspace_id: 1 }

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
const cases: Array<[string, string, string]> = [
  ['files', 'GET', '@/app/api/agents/[id]/files/route'],
  ['files', 'PUT', '@/app/api/agents/[id]/files/route'],
  ['diagnostics', 'GET', '@/app/api/agents/[id]/diagnostics/route'],
  ['attribution', 'GET', '@/app/api/agents/[id]/attribution/route'],
  ['soul', 'GET', '@/app/api/agents/[id]/soul/route'],
  ['soul', 'PUT', '@/app/api/agents/[id]/soul/route'],
]

async function call(mod: string, method: string, segment: string, id: string) {
  const handler = (await import(mod))[method] as Handler
  const init = method === 'PUT' ? { method, body: JSON.stringify({ file: 'SOUL.md', content: 'x', soul_content: 'x' }) } : { method }
  return handler(new NextRequest(`http://localhost/api/agents/${id}/${segment}`, init), { params: Promise.resolve({ id }) })
}

describe('agent keys are confined to their own agent on per-agent routes', () => {
  beforeEach(() => {
    vi.resetModules()
    requireRoleMock.mockReturnValue({ user: agentKeyUser })
  })

  it.each(cases)('%s %s denies another agent (by name and by id)', async (segment, method, mod) => {
    for (const id of ['agent-b', '99']) {
      const res = await call(mod, method, segment, id)
      expect(res.status, `${segment} ${method} ${id}`).toBe(403)
    }
  })

  it.each(cases)('%s %s lets the agent reach its own record', async (segment, method, mod) => {
    for (const id of ['agent-a', '42']) {
      const res = await call(mod, method, segment, id)
      expect(res.status, `${segment} ${method} ${id}`).not.toBe(403)
    }
  })

  it('admin-scoped and human callers are not restricted', async () => {
    requireRoleMock.mockReturnValue({ user: { ...agentKeyUser, role: 'admin' } })
    expect((await call('@/app/api/agents/[id]/diagnostics/route', 'GET', 'diagnostics', 'agent-b')).status).not.toBe(403)
    requireRoleMock.mockReturnValue({ user: { id: 2, username: 'op', role: 'operator', workspace_id: 1 } })
    expect((await call('@/app/api/agents/[id]/diagnostics/route', 'GET', 'diagnostics', 'agent-b')).status).not.toBe(403)
  })
})
