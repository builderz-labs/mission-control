import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const requireRoleMock = vi.fn()
const denyMock = vi.fn()
const runOpenClawMock = vi.fn()

vi.mock('@/lib/auth', () => ({ requireRole: requireRoleMock }))
vi.mock('@/lib/workspace-isolation', () => ({ denyUnscopedResourceForStrictWorkspace: denyMock }))
vi.mock('@/lib/command', () => ({
  runOpenClaw: runOpenClawMock,
  runCommand: runOpenClawMock,
  runClawdbot: runOpenClawMock,
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), child: vi.fn(function (this: any) { return this }) } }))
vi.mock('@/lib/db', () => ({ logAuditEvent: vi.fn(), getDatabase: vi.fn(() => ({ prepare: vi.fn(() => ({ get: vi.fn(), all: vi.fn(() => []), run: vi.fn() })) })) }))
vi.mock('@/lib/rate-limit', () => ({
  openClawMaintenanceLimiter: vi.fn(() => null),
  mutationLimiter: vi.fn(() => null),
}))

const routes: Array<[string, string[]]> = [
  ['@/app/api/openclaw/update/route', ['POST']],
  ['@/app/api/openclaw/doctor/route', ['GET', 'POST']],
  ['@/app/api/pty/setup/route', ['GET', 'POST']],
  ['@/app/api/nodes/route', ['GET', 'POST']],
]

describe('host-level routes fail closed for strict workspaces', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    requireRoleMock.mockReturnValue({ user: { id: 1, username: 'ws-admin', role: 'admin', workspace_id: 5 } })
    denyMock.mockReturnValue(NextResponse.json({ error: 'strict' }, { status: 403 }))
  })

  for (const [mod, methods] of routes) {
    for (const method of methods) {
      it(`${method} ${mod} returns 403 and never runs host commands`, async () => {
        const handler = (await import(mod))[method]
        const init = method === 'POST' ? { method, body: JSON.stringify({ action: 'check', targetVersion: '1.0.0' }), headers: { 'content-type': 'application/json' } } : { method }
        const res = await handler(new NextRequest('http://localhost/api/x', init))
        expect(res.status).toBe(403)
        expect(denyMock).toHaveBeenCalled()
        expect(runOpenClawMock).not.toHaveBeenCalled()
      })
    }
  }
})
