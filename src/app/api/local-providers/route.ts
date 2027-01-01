import { z } from 'zod'
import { boundSession } from '@/lib/browser-session'
import { getDatabase } from '@/lib/db'
import { heavyLimiter, mutationLimiter, readLimiter } from '@/lib/rate-limit'
import { isRequestSecure, MC_SESSION_COOKIE_NAME } from '@/lib/session-cookie'
import { grants } from '@/lib/local-providers/grants'
import { discover, hostConfig, inventory, preview, providers as runtimeIds, scanDisabled } from '@/lib/local-providers/discovery'

const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('request'), task: z.number().int().positive() }),
  z.strictObject({ action: z.literal('confirm'), id: z.uuid(), code: z.string().regex(/^[a-f0-9]{16}$/) }),
  z.strictObject({ action: z.literal('revoke'), id: z.uuid() }),
  z.strictObject({ action: z.literal('scan'), host: z.string().max(64), account: z.string().max(64) }),
  z.strictObject({ action: z.literal('preview'), provider: z.enum(runtimeIds),
    host: z.string().max(64), account: z.string().max(64),
    model: z.string().min(1).max(128), effort: z.string().max(16).nullable() }),
])

function respond(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

async function readAction(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return null
  const bytes = new Uint8Array(2048)
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)))
      if (value.length > bytes.length - length) {
        await reader.cancel()
        return null
      }
      bytes.set(value, length)
      length += value.length
    }
  } catch { return null }
  finally { reader.releaseLock() }
}

async function handle(request: Request) {
  const config = hostConfig()
  const write = request.method === 'POST'
  const headers = request.headers
  if (!config || !isRequestSecure(request) || headers.get('host') !== new URL(config.origin).host ||
      (write && headers.get('origin') !== config.origin) || headers.get('sec-fetch-site') !== 'same-origin') {
    return respond({ error: 'Use the configured HTTPS host.' }, 403)
  }
  const cookie = headers.get('cookie')?.split(';').map(c => c.trim()).find(c => c.startsWith(MC_SESSION_COOKIE_NAME + '='))
  const user = cookie && boundSession(headers, cookie.slice(MC_SESSION_COOKIE_NAME.length + 1))
  if (!user || !user.is_approved || user.workspace_id !== config.workspace) {
    return respond({ error: 'Sign in to the authorized workspace.' }, 403)
  }
  const limited = (write ? mutationLimiter : readLimiter)(request)
  if (limited) return limited
  const admin = user.role === 'admin'
  const db = getDatabase()
  const shared = () => !!db.prepare("SELECT 1 FROM workspaces WHERE id = ? AND tenant_id = ? AND isolation = 'shared'")
    .get(user.workspace_id, user.tenant_id)
  if (!shared()) return respond({ error: 'Host access requires the configured shared workspace.' }, 403)
  const info = { host: config.host, admin, account: admin ? config.account : null }
  const scope = JSON.stringify([config.origin, config.host, config.account])
  const workspace = () => admin ? {
    inventory: inventory(), scanDisabled: scanDisabled(),
    held: db.prepare("SELECT COUNT(*) FROM tasks WHERE workspace_id = ? AND status = 'awaiting_owner'")
      .pluck().get(user.workspace_id),
    registrations: db.prepare(`
      SELECT runtime_type AS provider, COUNT(*) AS count FROM agents
      WHERE workspace_id = ? AND runtime_type IN ('claude','codex','opencode','hermes','openclaw')
      GROUP BY runtime_type
    `).all(user.workspace_id),
  } : {}
  if (!write) return respond({ ...info, ...workspace(), ...grants(db, scope, user, { action: 'read' }) })
  if (headers.get('content-type') !== 'application/json' || Number(headers.get('content-length')) > 2048) {
    return respond({ error: 'Invalid request.' }, 400)
  }
  const parsed = action.safeParse(await readAction(request))
  if (!parsed.success) return respond({ error: 'Invalid request.' }, 400)
  // Session, permissions and workspace may have changed during either await.
  const stillAuthorized = () => {
    const current = boundSession(headers, cookie.slice(MC_SESSION_COOKIE_NAME.length + 1))
    return current?.is_approved && current.id === user.id && current.role === user.role &&
      current.sessionId === user.sessionId && current.workspace_id === user.workspace_id &&
      current.tenant_id === user.tenant_id && shared()
  }
  if (!stillAuthorized()) return respond({ error: 'Host access changed. Refresh the workspace.' }, 403)
  const input = parsed.data
  if (input.action === 'scan' || input.action === 'preview') {
    if (!admin) return respond({ error: 'Admin access required.' }, 403)
    if (input.host !== config.host || input.account !== config.account) {
      return respond({ error: 'The host or account changed. Refresh before choosing a route.' }, 409)
    }
    const limit = heavyLimiter(request)
    if (limit) return limit
    const providers = await discover()
    if (!stillAuthorized()) return respond({ error: 'Host access changed. Refresh the workspace.' }, 403)
    if (!providers.length) return respond({ error: 'Host scanning is disabled.' }, 403)
    if (input.action === 'scan') return respond({ ...info, providers })
    const route = preview(providers, input.provider, input.model, input.effort)
    if (!route) return respond({ error: 'Route unavailable. Check the host and scan again.' }, 409)
    return respond({ ...info, providers, route })
  }
  const result = grants(db, scope, user, input)
  return result ? respond({ ...info, ...workspace(), ...result }) : respond({ error: 'Request unavailable or expired. Refresh the host state.' }, 409)
}

export const GET = handle
export const POST = handle
