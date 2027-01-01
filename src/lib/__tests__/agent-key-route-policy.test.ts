// @vitest-environment node
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import * as replay from '@/app/api/activities/replay/route'
import * as extensions from '@/app/api/extensions/route'
import * as providers from '@/app/api/local-providers/route'
import * as knowledge from '@/app/api/memory/knowledge/route'
import * as missions from '@/app/api/missions/route'
import { createSession, hashApiKey } from '@/lib/auth'
import { releases } from '@/lib/extensions/catalog'
import { runMigrations } from '@/lib/migrations'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Every API handler must state how it treats an agent-scoped, non-admin key.
 * A handler passes when it is admin-only, calls one of the guards below, is
 * covered by a scoped handler test below, or is listed in UNGUARDED with
 * a reason. New handlers must satisfy one of these checks.
 * Additional behavior is covered by agent-key-confinement.test.ts.
 */
const API_ROOT = join(process.cwd(), 'src/app/api')

const GUARD = new RegExp(
  `\\b(?:${[
    'denyConfinedAgent',
    'requireAgentSelfAccess',
    'requireAgentTaskAccess',
    'requireAgentNameAccess',
    'requireGatewaySessionAccess',
    'gatewaySessionAccess',
    'agentLabelAccess',
    'isConfinedAgent',
    'canReceiveEvent',
    'denyAgentIdentityChange',
  ].join('|')})\\(`,
)

const PUBLIC = 'reachable without agent identity; no agent data'
const ADMIN_INLINE = 'checks for the admin role in the handler'
const OWN_CHECK = 'compares agent_name in the handler'
const CATALOG = 'static or host-level catalog; no per-agent data'
const SHARED_MEMORY = 'workspace memory is shared by its agents'
const SHARED_WORK = 'workspace configuration or totals shared by its agents'

const UNGUARDED: Record<string, string> = {
  'GET adapters': CATALOG,
  'GET agent-runtimes': CATALOG,
  'GET agents': OWN_CHECK,
  'POST agents': OWN_CHECK,
  'PATCH agents/[id]/soul': 'lists SOUL templates; no agent record is read',
  'GET alerts': SHARED_WORK,
  'GET auth/access-requests': ADMIN_INLINE,
  'POST auth/access-requests': ADMIN_INLINE,
  'POST auth/google': PUBLIC,
  'POST auth/google/disconnect': 'changes only the signed-in user',
  'POST auth/login': PUBLIC,
  'POST auth/logout': PUBLIC,
  'GET auth/me': 'returns only the caller',
  'PATCH auth/me': 'changes only the signed-in user; keys have no user row',
  'GET auth/users': ADMIN_INLINE,
  'POST auth/users': ADMIN_INLINE,
  'PUT auth/users': ADMIN_INLINE,
  'DELETE auth/users': ADMIN_INLINE,
  'GET docs': PUBLIC,
  'GET docs/content': SHARED_MEMORY,
  'GET docs/search': SHARED_MEMORY,
  'GET docs/tree': SHARED_MEMORY,
  'GET frameworks': CATALOG,
  'GET gateways/control': 'running state only; no address or credentials',
  'GET health': PUBLIC,
  'GET hermes': 'installed and running state with counts only',
  'GET index': PUBLIC,
  'GET memory': SHARED_MEMORY,
  'POST memory': SHARED_MEMORY,
  'GET memory/context': SHARED_MEMORY,
  'GET memory/graph': SHARED_MEMORY,
  'GET memory/health': SHARED_MEMORY,
  'GET memory/links': SHARED_MEMORY,
  'POST memory/process': SHARED_MEMORY,
  'GET memory/search': SHARED_MEMORY,
  'POST memory/search': SHARED_MEMORY,
  'GET mentions': 'names that can be mentioned; agents need it to collaborate',
  'GET onboarding': SHARED_WORK,
  'GET openclaw/version': PUBLIC,
  'GET pipelines': SHARED_WORK,
  'GET projects': SHARED_WORK,
  'GET projects/[id]': SHARED_WORK,
  'GET projects/[id]/agents': SHARED_WORK,
  'GET pty/setup': CATALOG,
  'GET releases/check': PUBLIC,
  'GET schedule-parse': PUBLIC,
  'GET sessions/transcript': 'guarded in src/lib/session-transcript-route.ts',
  'GET setup': PUBLIC,
  'POST setup': PUBLIC,
  'GET skills': CATALOG,
  'GET skills/registry': CATALOG,
  'PUT skills/registry': 'scans the submitted text; stores nothing',
  'GET standup': SHARED_WORK,
  'GET tasks': OWN_CHECK,
  'GET tasks/queue': OWN_CHECK,
  'GET tasks/regression': SHARED_WORK,
  'GET v1/evals/leaderboard': SHARED_WORK,
  'GET webhooks/verify-docs': CATALOG,
  'GET workflows': SHARED_WORK,
  'GET workload': SHARED_WORK,
  'GET workspaces': SHARED_WORK,
  'GET workspaces/[id]': SHARED_WORK,
}

const HANDLER = /export (?:async )?(?:function|const) (GET|POST|PUT|PATCH|DELETE)\b/g
// `export { GET } from`, `export { x as GET }` and `export * from` hide the handler body.
const REEXPORT = /export (?:\*|\{[^}]*\b(?:GET|POST|PUT|PATCH|DELETE)\b)/

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return routeFiles(path)
    return entry.name === 'route.ts' ? [path] : []
  })
}

const files = routeFiles(API_ROOT)
const handlers = files.flatMap((file) => {
  const source = readFileSync(file, 'utf8')
  const route = relative(API_ROOT, file).replace(/\/route\.ts$/, '')
  const starts = [...source.matchAll(HANDLER)]
  return starts.map((match) => {
    // A top-level function ends at the first closing brace in column one, so a
    // guard in a helper below does not count for the handler.
    const rest = source.slice(match.index)
    const end = rest.search(/\n\}/)
    return { name: `${match[1]} ${route}`, body: end < 0 ? rest : rest.slice(0, end) }
  })
})

function isDecided(body: string): boolean {
  if (GUARD.test(body)) return true
  // A handler with any weaker branch is not admin-only.
  const roles = [...body.matchAll(/requireRole\(\w+, ['"](\w+)['"]\)/g)].map((match) => match[1])
  return roles.length > 0 && roles.every((role) => role === 'admin')
}

// These handlers delegate authorization or enforce a human session directly.
// Exercise each actual method and path, including the role boundary, rather
// than treating all callers of a particular helper as safe.
const routes = {
  'activities/replay': replay,
  extensions,
  'local-providers': providers,
  'memory/knowledge': knowledge,
  missions,
}
const project = { id: 41, name: 'Example' }
const cases = [
  { path: 'activities/replay', method: 'GET', query: '?task=42', role: 'viewer' },
  { path: 'extensions', method: 'GET', role: 'admin' },
  { path: 'extensions', method: 'POST', role: 'admin', body: {
    action: 'pin', workspaceId: 1, revision: 0, id: 'agent-security',
    publisher: 'mission-control', digest: releases('agent-security')[0].digest,
  } },
  { path: 'local-providers', method: 'GET', role: 'viewer' },
  { path: 'local-providers', method: 'POST', role: 'viewer', body: { action: 'request', task: 42 } },
  { path: 'memory/knowledge', method: 'GET', query: '?projectId=41', role: 'viewer' },
  { path: 'memory/knowledge', method: 'POST', role: 'operator', body: {
    action: 'create', projectId: 41, title: 'Review', kind: 'decision', body: 'Example',
  } },
  { path: 'missions', method: 'GET', role: 'viewer' },
  { path: 'missions', method: 'POST', role: 'operator', body: {
    workspace_id: 1, command: { action: 'create', requestId: 'a'.repeat(32),
      plan: { project, goal: 'Example', budgetUsd: null, steps: [{ title: 'Review', agent: null, after: [] }] } },
  } },
] as const

let db: Database.Database
vi.mock('@/lib/db', () => ({ getDatabase: () => db }))
vi.mock('@/lib/security-events', () => ({ logSecurityEvent: vi.fn() }))
vi.mock('@/lib/rate-limit', () => ({ readLimiter: () => null, mutationLimiter: () => null, heavyLimiter: () => null }))

describe('scoped handler authorization', () => {
  const origin = 'https://fixture.invalid'
  const ids = { viewer: 91, operator: 92, admin: 93 }
  const keys = { operator: 'mca_' + '1'.repeat(48), admin: 'mca_' + '2'.repeat(48) }

  beforeEach(() => {
    vi.stubEnv('MC_LOCAL_PROVIDER_ORIGIN', origin)
    vi.stubEnv('MC_LOCAL_PROVIDER_HOST', 'fixture')
    vi.stubEnv('MC_LOCAL_PROVIDER_ACCOUNT', 'fixture')
    vi.stubEnv('MC_LOCAL_PROVIDER_WORKSPACE', '1')
    vi.stubEnv('MC_DISABLE_RUNTIME_SCAN', '1')
    db = new Database(':memory:')
    runMigrations(db)
    db.exec(`
      INSERT INTO tasks (id, title, workspace_id) VALUES (42, 'Example', 1);
      INSERT INTO projects (id, workspace_id, name, slug, ticket_prefix) VALUES (41, 1, 'Example', 'example', 'EX');
      INSERT INTO agents (id, name, role, workspace_id) VALUES (43, 'Example', 'coder', 1);
    `)
    for (const [role, id] of Object.entries(ids)) {
      db.prepare('INSERT INTO users (id, username, display_name, password_hash, role) VALUES (?, ?, ?, ?, ?)')
        .run(id, role, role, 'unused', role)
    }
    for (const [role, key] of Object.entries(keys)) {
      db.prepare('INSERT INTO agent_api_keys (agent_id, workspace_id, name, key_hash, key_prefix, scopes) VALUES (43, 1, ?, ?, ?, ?)')
        .run(role, hashApiKey(key), 'mca_', JSON.stringify([role]))
    }
  })
  afterEach(() => {
    db.close()
    vi.unstubAllEnvs()
  })

  it('keeps page and auth/me revisions aligned through profile edits and cookie rotation', async () => {
    const { GET } = await import('@/app/api/auth/me/route')
    const { browserSession } = await import('@/lib/browser-session')
    const { sessionRevision } = await import('@/lib/session-revision')
    const cookie = () => '__Host-mc-session=' + createSession(ids.admin).token
    const headers = new Headers({ cookie: cookie() })
    const me = async () => {
      const response = await GET(new Request(origin + '/control/api/auth/me', { headers }))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toContain('no-store')
      const { user } = await response.json()
      expect(user).not.toHaveProperty('sessionId')
      return user
    }
    const original = browserSession(headers)!
    const revision = sessionRevision(original)
    expect(await me()).toMatchObject({
      id: ids.admin, tenant_id: 1, workspace_id: 1, role: 'admin', approved: true,
      sessionRevision: revision, canManageExtensions: true,
    })
    db.prepare('UPDATE users SET display_name=?, avatar_url=? WHERE id=?').run('Changed', '/fixture.png', ids.admin)
    expect(await me()).toMatchObject({ display_name: 'Changed', avatar_url: '/fixture.png', sessionRevision: revision })
    for (const change of [{ id: 8 }, { workspace_id: 2 }, { tenant_id: 2 }, { role: 'viewer' as const },
      { is_approved: 0 }, { sessionId: original.sessionId + 1 }]) {
      expect(sessionRevision({ ...original, ...change })).not.toBe(revision)
    }
    vi.stubEnv('MC_PROXY_AUTH_HEADER', 'x-fixture-user')
    vi.stubEnv('MC_PROXY_HEADER_SECRET', 'synthetic-only')
    headers.set('x-mission-control-proxy-secret', 'synthetic-only')
    headers.set('x-fixture-user', 'admin')
    expect(await me()).toMatchObject({ sessionRevision: revision, canManageExtensions: false })
    const grant = async () => {
      headers.set('x-mc-page', 'payments')
      const response = await GET(new Request(origin + '/control/api/auth/me', { headers }))
      return (await response.json()).pageAllowed
    }
    const release = releases('payments')[0]
    db.prepare(`INSERT INTO extension_pins
      (workspace_id,extension_id,publisher,digest,grant_name,enabled,revision)
      VALUES (1,'payments',?,?,?,1,1)`).run(release.publisher, release.digest, release.capability)
    vi.stubEnv('MC_PAYMENTS_PREVIEW', '0')
    expect(await grant()).toBe(false)
    vi.stubEnv('MC_PAYMENTS_PREVIEW', '1')
    expect(await grant()).toBe(true)
    expect((await extensions.GET(new Request(origin + '/api/extensions', { headers }))).status).toBe(403)
    db.exec('UPDATE extension_pins SET enabled=0')
    expect(await grant()).toBe(false)
    expect(db.prepare('SELECT count(*) FROM extension_audit').pluck().get()).toBe(0)
    headers.set('cookie', cookie())
    const rotated = sessionRevision(browserSession(headers)!)
    expect(rotated).not.toBe(revision)
    expect((await me()).sessionRevision).toBe(rotated)
    headers.set('x-fixture-user', 'viewer')
    expect(browserSession(headers)).toBeNull()
    expect(await grant()).toBeUndefined()
    expect(await me()).toMatchObject({ id: ids.viewer, role: 'viewer', canManageExtensions: false })
    headers.delete('cookie')
    expect(browserSession(headers)).toBeNull()
    headers.set('x-fixture-user', 'admin')
    expect((await me()).sessionRevision).not.toBe(rotated)
    expect(await grant()).toBeUndefined()
    expect((await extensions.GET(new Request(origin + '/api/extensions', { headers }))).status).toBe(403)
  })

  for (const entry of cases) {
    const { method, path, role } = entry
    it(`${method} ${path} requires ${role} access and enforces its key policy`, async () => {
      const session = (id: number) => ({ cookie: '__Host-mc-session=' + createSession(id).token })
      const call = async (headers: Record<string, string>) => {
        const url = origin + '/api/' + path + ('query' in entry ? entry.query : '')
        const request = new NextRequest(url, {
          method, body: 'body' in entry ? JSON.stringify(entry.body) : undefined,
          headers: { origin, host: 'fixture.invalid', 'sec-fetch-site': 'same-origin',
            'content-type': 'application/json', ...headers },
        })
        const handler = entry.method === 'POST' ? routes[entry.path].POST : routes[entry.path].GET
        return (await handler(request)).status
      }

      expect(await call({})).toBe(path === 'local-providers' ? 403 : 401)
      expect(await call({ 'x-api-key': keys.operator })).toBe(403)
      if (role !== 'viewer') expect(await call(session(role === 'admin' ? ids.operator : ids.viewer))).toBe(403)
      // Only Knowledge permits admin-scoped keys. Its operator-scoped keys remain confined.
      expect(await call({ 'x-api-key': keys.admin })).toBe(path === 'memory/knowledge' ? 200 : 403)
      expect(await call(session(ids[role]))).toBe(200)
    })
  }
})

describe('agent key policy', () => {
  it('finds the API handlers', () => {
    expect(handlers.length).toBeGreaterThan(200)
  })

  it('declares handlers in a form this test can read', () => {
    expect(files.filter((file) => REEXPORT.test(readFileSync(file, 'utf8')))).toEqual([])
  })

  it('has a decision for every handler', () => {
    const undecided = handlers
      .filter(({ name, body }) => !isDecided(body) && !(name in UNGUARDED))
      .map(({ name }) => name)
    expect(undecided.sort()).toEqual(cases.map(({ method, path }) => `${method} ${path}`).sort())
  })

  it('has no stale entries', () => {
    const open = new Set(handlers.filter(({ body }) => !isDecided(body)).map(({ name }) => name))
    expect(Object.keys(UNGUARDED).filter((name) => !open.has(name))).toEqual([])
  })

  it('verifies the inline claims it can', () => {
    const byName = new Map(handlers.map(({ name, body }) => [name, body]))
    for (const [name, reason] of Object.entries(UNGUARDED)) {
      if (reason === ADMIN_INLINE) expect(byName.get(name), name).toMatch(/role !== 'admin'/)
      if (reason === OWN_CHECK) expect(byName.get(name), name).toMatch(/auth\.user\.agent_name/)
    }
    expect(readFileSync(join(process.cwd(), 'src/lib/session-transcript-route.ts'), 'utf8')).toMatch(GUARD)
  })
})
