import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Every API handler must state how it treats an agent-scoped, non-admin key.
 * A handler passes when it is admin-only, calls one of the guards below, or is
 * listed in UNGUARDED with the reason it is safe. A new handler with neither
 * fails here instead of becoming another advisory.
 *
 * This checks that a decision was made, not that it is right: behavior is
 * covered by agent-key-confinement.test.ts.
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
  'GET settings/general': 'single non-sensitive navigation preference; no per-agent data',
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
    expect(undecided).toEqual([])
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
