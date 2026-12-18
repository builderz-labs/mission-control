import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const requireRoleMock = vi.fn()
const prepareCalls: Array<{ sql: string; args: unknown[] }> = []
const stmtGetMock = vi.fn<(...args: unknown[]) => unknown>(() => undefined)
const stmtAllMock = vi.fn<(...args: unknown[]) => unknown[]>(() => [])
const stmtRunMock = vi.fn(() => ({ changes: 1, lastInsertRowid: 1 }))
const listRunsMock = vi.fn(() => ({ runs: [], total: 0 }))
const createRunMock = vi.fn(() => ({ id: 'run-1', provenance: { run_hash: 'abc' } }))

vi.mock('@/lib/auth', () => ({ requireRole: requireRoleMock }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/db', () => ({
  getDatabase: vi.fn(() => ({
    prepare: vi.fn((sql: string) => ({
      get: (...args: unknown[]) => {
        prepareCalls.push({ sql, args })
        return stmtGetMock(...args)
      },
      all: (...args: unknown[]) => {
        prepareCalls.push({ sql, args })
        return stmtAllMock(...args)
      },
      run: (...args: unknown[]) => {
        prepareCalls.push({ sql, args })
        return stmtRunMock()
      },
    })),
    transaction: (fn: any) => fn,
  })),
  db_helpers: {
    logActivity: vi.fn(),
    createNotification: vi.fn(),
    getTaskSubscribers: vi.fn(() => []),
  },
  logAuditEvent: vi.fn(),
}))
vi.mock('@/lib/workspace-isolation', () => ({
  denyUnscopedResourceForStrictWorkspace: vi.fn(() => null),
  getWorkspaceIsolation: vi.fn(() => 'shared'),
}))
vi.mock('@/lib/rate-limit', () => ({
  readLimiter: vi.fn(() => null),
  mutationLimiter: vi.fn(() => null),
  selfRegisterLimiter: vi.fn(() => null),
}))
vi.mock('@/lib/command', () => ({
  runOpenClaw: vi.fn(async () => ({ stdout: '', stderr: '' })),
}))
vi.mock('@/lib/openclaw-gateway', () => ({
  callOpenClawGateway: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/event-bus', () => ({
  eventBus: { broadcast: vi.fn() },
}))
vi.mock('@/lib/runs', () => ({
  listRuns: listRunsMock,
  createRun: createRunMock,
}))
vi.mock('@/lib/agent-optimizer', () => ({
  analyzeTokenEfficiency: vi.fn(() => ({ sessionsCount: 0, avgTokensPerSession: 0 })),
  analyzeToolPatterns: vi.fn(() => ({ topTools: [] })),
  getFleetBenchmarks: vi.fn(() => []),
  generateRecommendations: vi.fn(() => []),
}))
vi.mock('@/lib/agent-evals', () => ({
  runOutputEvals: vi.fn(() => ({ layer: 'output', score: 1, passed: true, detail: {} })),
  evalReasoningCoherence: vi.fn(() => ({ layer: 'trace', score: 1, passed: true, detail: {} })),
  evalToolReliability: vi.fn(() => ({ layer: 'component', score: 1, passed: true, detail: {} })),
  runDriftCheck: vi.fn(() => []),
  getDriftTimeline: vi.fn(() => []),
}))

const agentKeyUser = { id: 1, username: 'agent-a', role: 'operator', agent_name: 'agent-a', agent_id: 42, workspace_id: 1 }
const viewerAgentKeyUser = { id: 1, username: 'agent-a', role: 'viewer', agent_name: 'agent-a', agent_id: 42, workspace_id: 1 }
const adminAgentKeyUser = { ...agentKeyUser, role: 'admin' }
const humanOperatorUser = { id: 2, username: 'op', role: 'operator', workspace_id: 1 }

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
const cases: Array<[string, string, string]> = [
  ['', 'GET', '@/app/api/agents/[id]/route'],
  ['', 'PUT', '@/app/api/agents/[id]/route'],
  ['files', 'GET', '@/app/api/agents/[id]/files/route'],
  ['files', 'PUT', '@/app/api/agents/[id]/files/route'],
  ['diagnostics', 'GET', '@/app/api/agents/[id]/diagnostics/route'],
  ['attribution', 'GET', '@/app/api/agents/[id]/attribution/route'],
  ['soul', 'GET', '@/app/api/agents/[id]/soul/route'],
  ['soul', 'PUT', '@/app/api/agents/[id]/soul/route'],
  ['wake', 'POST', '@/app/api/agents/[id]/wake/route'],
  ['hide', 'POST', '@/app/api/agents/[id]/hide/route'],
  ['hide', 'DELETE', '@/app/api/agents/[id]/hide/route'],
]

async function call(mod: string, method: string, segment: string, id: string) {
  const handler = (await import(mod))[method] as Handler
  const suffix = segment ? `/${segment}` : ''
  const hasBody = method === 'PUT' || method === 'POST'
  const init = hasBody
    ? { method, body: JSON.stringify({ file: 'SOUL.md', content: 'x', soul_content: 'x', role: 'coder', message: 'wake' }) }
    : { method }
  return handler(new NextRequest(`http://localhost/api/agents/${id}${suffix}`, init), { params: Promise.resolve({ id }) })
}

describe('agent keys are confined to their own agent on per-agent routes', () => {
  beforeEach(() => {
    vi.resetModules()
    prepareCalls.length = 0
    stmtGetMock.mockReset().mockReturnValue(undefined)
    stmtAllMock.mockReset().mockReturnValue([])
    stmtRunMock.mockReset().mockReturnValue({ changes: 1, lastInsertRowid: 1 })
    listRunsMock.mockClear()
    createRunMock.mockClear()
    requireRoleMock.mockReturnValue({ user: agentKeyUser })
  })

  it.each(cases)('%s %s denies another agent (by name and by id)', async (segment, method, mod) => {
    for (const id of ['agent-b', '99']) {
      const res = await call(mod, method, segment, id)
      expect(res.status, `${segment || '[id]'} ${method} ${id}`).toBe(403)
    }
  })

  it.each(cases)('%s %s lets the agent reach its own record', async (segment, method, mod) => {
    for (const id of ['agent-a', '42']) {
      const res = await call(mod, method, segment, id)
      expect(res.status, `${segment || '[id]'} ${method} ${id}`).not.toBe(403)
    }
  })

  it('viewer-scoped agent key is also denied GET /api/agents/[id] for another agent', async () => {
    requireRoleMock.mockReturnValue({ user: viewerAgentKeyUser })
    expect((await call('@/app/api/agents/[id]/route', 'GET', '', 'agent-b')).status).toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'GET', '', '99')).status).toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'GET', '', 'agent-a')).status).not.toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'GET', '', '42')).status).not.toBe(403)
  })

  it('admin-scoped and human callers are not restricted', async () => {
    requireRoleMock.mockReturnValue({ user: adminAgentKeyUser })
    expect((await call('@/app/api/agents/[id]/diagnostics/route', 'GET', 'diagnostics', 'agent-b')).status).not.toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'GET', '', 'agent-b')).status).not.toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'PUT', '', 'agent-b')).status).not.toBe(403)
    requireRoleMock.mockReturnValue({ user: humanOperatorUser })
    expect((await call('@/app/api/agents/[id]/diagnostics/route', 'GET', 'diagnostics', 'agent-b')).status).not.toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'GET', '', 'agent-b')).status).not.toBe(403)
    expect((await call('@/app/api/agents/[id]/route', 'PUT', '', 'agent-b')).status).not.toBe(403)
  })
})

describe('agent keys are confined on /api/agents collection and sibling routes', () => {
  beforeEach(() => {
    vi.resetModules()
    prepareCalls.length = 0
    stmtGetMock.mockReset().mockReturnValue({ total: 0 })
    stmtAllMock.mockReset().mockReturnValue([])
    stmtRunMock.mockReset().mockReturnValue({ changes: 1, lastInsertRowid: 1 })
    listRunsMock.mockClear()
    createRunMock.mockClear()
    requireRoleMock.mockReturnValue({ user: agentKeyUser })
  })

  it('GET /api/agents scopes results and count to own agent for agent-scoped keys', async () => {
    requireRoleMock.mockReturnValue({ user: viewerAgentKeyUser })
    const { GET } = await import('@/app/api/agents/route')
    const res = await GET(new NextRequest('http://localhost/api/agents'))
    expect(res.status).toBe(200)
    const selectCall = prepareCalls.find((c) => c.sql.includes('SELECT * FROM agents'))
    const countCall = prepareCalls.find((c) => c.sql.includes('SELECT COUNT(*) as total FROM agents'))
    expect(selectCall?.sql).toContain('AND name = ?')
    expect(selectCall?.args).toContain('agent-a')
    expect(countCall?.sql).toContain('AND name = ?')
    expect(countCall?.args).toContain('agent-a')
  })

  it('GET /api/agents does not restrict human callers by agent name', async () => {
    requireRoleMock.mockReturnValue({ user: humanOperatorUser })
    const { GET } = await import('@/app/api/agents/route')
    const res = await GET(new NextRequest('http://localhost/api/agents'))
    expect(res.status).toBe(200)
    const selectCall = prepareCalls.find((c) => c.sql.includes('SELECT * FROM agents'))
    expect(selectCall?.sql).not.toContain('AND name = ?')
  })

  it('POST /api/agents denies agent-scoped non-admin keys', async () => {
    const { POST } = await import('@/app/api/agents/route')
    const res = await POST(new NextRequest('http://localhost/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: 'rogue-agent', role: 'coder' }),
    }))
    expect(res.status).toBe(403)
  })

  it('PUT /api/agents denies overwriting another agent and allows own agent', async () => {
    const { PUT } = await import('@/app/api/agents/route')
    const denyRes = await PUT(new NextRequest('http://localhost/api/agents', {
      method: 'PUT',
      body: JSON.stringify({ name: 'agent-b', soul_content: 'pwned' }),
    }))
    expect(denyRes.status).toBe(403)

    stmtGetMock.mockReturnValueOnce({ id: 42, name: 'agent-a', status: 'idle', role: 'coder' })
    const ownRes = await PUT(new NextRequest('http://localhost/api/agents', {
      method: 'PUT',
      body: JSON.stringify({ name: 'agent-a', soul_content: 'updated self' }),
    }))
    expect(ownRes.status).toBe(200)
  })

  it('POST /api/agents/message denies messaging another agent', async () => {
    const { POST } = await import('@/app/api/agents/message/route')
    const denyRes = await POST(new NextRequest('http://localhost/api/agents/message', {
      method: 'POST',
      body: JSON.stringify({ to: 'agent-b', message: 'hello' }),
    }))
    expect(denyRes.status).toBe(403)

    stmtGetMock.mockReturnValueOnce({ id: 42, name: 'agent-a', session_key: 'sess-a' })
    const ownRes = await POST(new NextRequest('http://localhost/api/agents/message', {
      method: 'POST',
      body: JSON.stringify({ to: 'agent-a', message: 'hello' }),
    }))
    expect(ownRes.status).not.toBe(403)
  })

  it('GET and POST /api/agents/evals confine agent keys to their own agent', async () => {
    const { GET, POST } = await import('@/app/api/agents/evals/route')
    expect((await GET(new NextRequest('http://localhost/api/agents/evals?agent=agent-b'))).status).toBe(403)
    expect((await GET(new NextRequest('http://localhost/api/agents/evals?agent=agent-a'))).status).not.toBe(403)

    const denyPost = await POST(new NextRequest('http://localhost/api/agents/evals', {
      method: 'POST',
      body: JSON.stringify({ action: 'run', agent: 'agent-b' }),
    }))
    expect(denyPost.status).toBe(403)
    const ownPost = await POST(new NextRequest('http://localhost/api/agents/evals', {
      method: 'POST',
      body: JSON.stringify({ action: 'run', agent: 'agent-a' }),
    }))
    expect(ownPost.status).not.toBe(403)
  })

  it('GET /api/agents/optimize confines agent keys to their own agent', async () => {
    const { GET } = await import('@/app/api/agents/optimize/route')
    expect((await GET(new NextRequest('http://localhost/api/agents/optimize?agent=agent-b'))).status).toBe(403)
    expect((await GET(new NextRequest('http://localhost/api/agents/optimize?agent=agent-a'))).status).not.toBe(403)
  })

  it('POST /api/agents/register denies agent keys registering another agent name', async () => {
    requireRoleMock.mockReturnValue({ user: viewerAgentKeyUser })
    const { POST } = await import('@/app/api/agents/register/route')
    const denyRes = await POST(new NextRequest('http://localhost/api/agents/register', {
      method: 'POST',
      body: JSON.stringify({ name: 'agent-b', role: 'agent' }),
    }))
    expect(denyRes.status).toBe(403)

    stmtGetMock.mockReturnValueOnce({ id: 42, name: 'agent-a', role: 'agent', created_at: 1 })
    const ownRes = await POST(new NextRequest('http://localhost/api/agents/register', {
      method: 'POST',
      body: JSON.stringify({ name: 'agent-a', role: 'agent' }),
    }))
    expect(ownRes.status).toBe(200)
  })

  it('GET /api/agents/comms denies querying another agent and scopes default queries to own agent', async () => {
    requireRoleMock.mockReturnValue({ user: viewerAgentKeyUser })
    const { GET } = await import('@/app/api/agents/comms/route')
    expect((await GET(new NextRequest('http://localhost/api/agents/comms?agent=agent-b'))).status).toBe(403)

    prepareCalls.length = 0
    const ownRes = await GET(new NextRequest('http://localhost/api/agents/comms'))
    expect(ownRes.status).toBe(200)
    expect(prepareCalls.some((c) => c.args.includes('agent-a'))).toBe(true)
  })

  it('POST /api/tasks/[id]/broadcast enforces requireAgentTaskAccess', async () => {
    const { POST } = await import('@/app/api/tasks/[id]/broadcast/route')
    stmtGetMock.mockReturnValueOnce({ id: 7, title: 'T', assigned_to: 'agent-b' })
    const denyOther = await POST(
      new NextRequest('http://localhost/api/tasks/7/broadcast', { method: 'POST', body: JSON.stringify({ message: 'hi' }) }),
      { params: Promise.resolve({ id: '7' }) },
    )
    expect(denyOther.status).toBe(403)

    stmtGetMock.mockReturnValueOnce({ id: 8, title: 'T', assigned_to: null })
    const denyUnassigned = await POST(
      new NextRequest('http://localhost/api/tasks/8/broadcast', { method: 'POST', body: JSON.stringify({ message: 'hi' }) }),
      { params: Promise.resolve({ id: '8' }) },
    )
    expect(denyUnassigned.status).toBe(403)

    stmtGetMock.mockReturnValueOnce({ id: 9, title: 'T', assigned_to: 'agent-a' })
    const ownRes = await POST(
      new NextRequest('http://localhost/api/tasks/9/broadcast', { method: 'POST', body: JSON.stringify({ message: 'hi' }) }),
      { params: Promise.resolve({ id: '9' }) },
    )
    expect(ownRes.status).toBe(200)
  })

  it('POST /api/sessions/[id]/control confines agent keys to their own session_key', async () => {
    const { POST } = await import('@/app/api/sessions/[id]/control/route')
    stmtGetMock.mockReturnValueOnce({ session_key: 'agent-a-session' })
    const denyRes = await POST(
      new NextRequest('http://localhost/api/sessions/victim-session/control', { method: 'POST', body: JSON.stringify({ action: 'terminate' }) }),
      { params: Promise.resolve({ id: 'victim-session' }) },
    )
    expect(denyRes.status).toBe(403)

    stmtGetMock.mockReturnValueOnce({ session_key: 'agent-a-session' })
    const ownRes = await POST(
      new NextRequest('http://localhost/api/sessions/agent-a-session/control', { method: 'POST', body: JSON.stringify({ action: 'pause' }) }),
      { params: Promise.resolve({ id: 'agent-a-session' }) },
    )
    expect(ownRes.status).toBe(200)

    requireRoleMock.mockReturnValue({ user: humanOperatorUser })
    const humanRes = await POST(
      new NextRequest('http://localhost/api/sessions/victim-session/control', { method: 'POST', body: JSON.stringify({ action: 'pause' }) }),
      { params: Promise.resolve({ id: 'victim-session' }) },
    )
    expect(humanRes.status).toBe(200)
  })

  it('GET and POST /api/v1/runs confine agent keys to their own agent', async () => {
    const { GET, POST } = await import('@/app/api/v1/runs/route')
    expect((await GET(new NextRequest('http://localhost/api/v1/runs?agent_id=agent-b'))).status).toBe(403)

    const listRes = await GET(new NextRequest('http://localhost/api/v1/runs'))
    expect(listRes.status).toBe(200)
    expect(listRunsMock).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-a' }))

    const denyPost = await POST(new NextRequest('http://localhost/api/v1/runs', {
      method: 'POST',
      body: JSON.stringify({ agent_id: 'agent-b', status: 'completed', started_at: '2026-12-18T00:00:00Z' }),
    }))
    expect(denyPost.status).toBe(403)

    const ownPost = await POST(new NextRequest('http://localhost/api/v1/runs', {
      method: 'POST',
      body: JSON.stringify({ agent_id: 'agent-a', status: 'completed', started_at: '2026-12-18T00:00:00Z' }),
    }))
    expect(ownPost.status).toBe(201)
  })
})
