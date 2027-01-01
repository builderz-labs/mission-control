import { NextResponse } from 'next/server'
import type { User } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { isConfinedAgent } from './workspace-scope'

interface SessionOwner {
  sessionKey: string | null
  runtimeId: string
}

function normalizeRuntimeId(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '-')
}

function resolveOwner(user: User & { agent_name: string }): SessionOwner | null {
  const row = getDatabase()
    .prepare('SELECT name, session_key, config FROM agents WHERE name = ? AND workspace_id = ?')
    .get(user.agent_name, user.workspace_id ?? 1) as
    | { name?: string; session_key?: string | null; config?: string | null }
    | undefined
  if (!row) return null

  let openclawId = ''
  try {
    const parsed = row.config ? JSON.parse(row.config) : null
    if (typeof parsed?.openclawId === 'string') openclawId = parsed.openclawId
  } catch {
    // Malformed config: fall back to the agent name.
  }
  return {
    sessionKey: row.session_key || null,
    runtimeId: normalizeRuntimeId(openclawId || user.agent_name),
  }
}

/**
 * Build a predicate telling which gateway sessions the caller may touch.
 *
 * Gateway keys have the form `agent:<runtime id>:<scope>`. A confined agent
 * owns its registered `session_key` and every key under its own runtime id.
 * `session_key` and `openclawId` are therefore ownership data: routes must not
 * let a confined agent change them (see `denyAgentIdentityChange`).
 */
export function gatewaySessionAccess(user: User): (sessionKey: string) => boolean {
  if (!isConfinedAgent(user)) return key => !key.toLowerCase().includes(':mc-thread:')
  const owner = resolveOwner(user)
  if (!owner) return () => false

  return (sessionKey) => {
    if (sessionKey.toLowerCase().includes(':mc-thread:')) return false
    if (owner.sessionKey && sessionKey === owner.sessionKey) return true
    const [prefix, runtimeId] = sessionKey.split(':')
    return prefix === 'agent' && Boolean(runtimeId) && normalizeRuntimeId(runtimeId) === owner.runtimeId
  }
}

/**
 * Build a predicate telling which usage labels belong to the caller. Token
 * records name the agent by its record name or by its gateway runtime id.
 */
export function agentLabelAccess(user: User): (label: string) => boolean {
  if (!isConfinedAgent(user)) return () => true
  const owned = new Set([normalizeRuntimeId(user.agent_name)])
  const owner = resolveOwner(user)
  if (owner) owned.add(owner.runtimeId)
  return (label) => owned.has(normalizeRuntimeId(label))
}

/** Returns null when allowed, or a 403 NextResponse to return directly. */
export function requireGatewaySessionAccess(user: User, sessionKey: string): NextResponse | null {
  if (gatewaySessionAccess(user)(sessionKey)) return null
  return NextResponse.json(
    { error: 'Access denied: agent key may only control its own session.' },
    { status: 403 },
  )
}

const OPERATOR_MANAGED_FIELDS = ['session_key', 'config', 'gateway_config', 'runtime_type'] as const

/**
 * Session ownership, sandboxing and tool policy live in these fields. If a
 * confined agent could edit them on its own record, it could claim another
 * agent's session or lift its own restrictions.
 */
export function denyAgentIdentityChange(user: User, body: Record<string, unknown>): NextResponse | null {
  if (!isConfinedAgent(user)) return null
  const field = OPERATOR_MANAGED_FIELDS.find((name) => body?.[name] !== undefined)
  if (!field) return null
  return NextResponse.json(
    { error: `Access denied: agent keys may not change ${field}.` },
    { status: 403 },
  )
}
