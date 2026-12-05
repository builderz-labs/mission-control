import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Optional integrations that are simply not configured must not answer with
// 4xx: the dashboard polls them on boot and every 4xx shows up as a browser
// console error ("Failed to load resource") for every fresh install.

const requireRoleMock = vi.fn(() => ({ user: { username: 'admin', role: 'admin' } }))

vi.mock('@/lib/auth', () => ({ requireRole: requireRoleMock }))
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))
vi.mock('@/lib/rate-limit', () => ({
  readLimiter: vi.fn(() => null),
  mutationLimiter: vi.fn(() => null),
}))
vi.mock('@/lib/workspace-isolation', () => ({
  denyUnscopedResourceForStrictWorkspace: vi.fn(() => null),
}))
vi.mock('@/lib/config', () => ({ config: { openclawStateDir: '' } }))
vi.mock('@/lib/db', () => ({ getDatabase: vi.fn(), db_helpers: {} }))
vi.mock('@/lib/event-bus', () => ({ eventBus: { broadcast: vi.fn() } }))
vi.mock('@/lib/github-sync-engine', () => ({
  initializeLabels: vi.fn(),
  pullFromGitHub: vi.fn(),
}))
vi.mock('@/lib/github', () => ({
  getGitHubToken: vi.fn(async () => null),
  githubFetch: vi.fn(),
  fetchIssues: vi.fn(),
  fetchIssue: vi.fn(),
  createIssueComment: vi.fn(),
  updateIssueState: vi.fn(),
}))

describe('optional integration routes when unconfigured', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('GET /api/memory/graph returns an empty graph when no memory dir exists', async () => {
    const { GET } = await import('@/app/api/memory/graph/route')
    const res = await GET(new NextRequest('http://localhost/api/memory/graph?agent=all'))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ agents: [], available: false })
  })

  it('GET /api/github?action=stats reports configured:false without a token', async () => {
    const { GET } = await import('@/app/api/github/route')
    const res = await GET(new NextRequest('http://localhost/api/github?action=stats'))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ configured: false })
  })

  it('GET /api/github?action=issues still requires a token', async () => {
    const { GET } = await import('@/app/api/github/route')
    const res = await GET(new NextRequest('http://localhost/api/github?action=issues&repo=a/b'))
    expect(res.status).toBe(400)
  })
})
