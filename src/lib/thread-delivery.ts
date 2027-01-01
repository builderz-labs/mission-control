import type Database from 'better-sqlite3'
import { callOpenClawGateway } from './openclaw-gateway'
import { redactSecrets } from './secret-scanner'
import { scanForInjection } from './injection-guard'
import { resolveSharedRuntimeWorkspaceId } from './workspace-isolation'
import { z } from 'zod'
import { config } from './config'
import { getDetectedGatewayToken } from './gateway-runtime'
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep, isAbsolute } from 'node:path'

// The ordinary dashboard gateway is shared with browser operators. Thread
// delivery requires a separate server-only listener and isolated state.
function threadGateway(db: Database.Database) {
  const root = process.env.MC_THREAD_GATEWAY_STATE_DIR
  if (!root || !isAbsolute(root)) return null
  try {
    const state = realpathSync(root)
    const dashboard = realpathSync(config.openclawStateDir)
    if (state === dashboard || state.startsWith(dashboard + sep) || dashboard.startsWith(state + sep))
      return null
    const configPath = join(state, 'openclaw.json')
    if (
      realpathSync(configPath) !== configPath ||
      realpathSync(join(state, 'agents')) !== join(state, 'agents')
    )
      return null
    const { gateway } = JSON.parse(readFileSync(configPath, 'utf8'))
    const port = gateway?.port
    const token = gateway?.auth?.token
    if (
      gateway?.bind !== 'loopback' ||
      gateway?.auth?.mode !== 'token' ||
      typeof token !== 'string' ||
      !token.trim()
    )
      return null
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === Number(config.gatewayPort))
      return null
    if (token === getDetectedGatewayToken()) return null
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gateways'").get() &&
      db.prepare('SELECT 1 FROM gateways WHERE port=? OR token=?').get(port, token)
    )
      return null
    return { port, token, state }
  } catch {
    return null
  }
}

const frame = z.object({
  runId: z.string().optional(),
  sessionKey: z.string().optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  stream: z.string().optional(),
  seq: z.number().optional(),
  data: z.object({ phase: z.string().optional() }).optional(),
  message: z
    .object({
      content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]),
    })
    .optional(),
})

type Binding = { session_key: string | null; runtime_type: string | null }
function runtimeFor(binding: Binding, state: string) {
  if (binding.runtime_type && binding.runtime_type !== 'openclaw') return null
  const id = binding.session_key?.match(/^agent:([a-zA-Z0-9_-]+):.+$/)?.[1]
  if (!id) return null
  try {
    const sessions = join(state, 'agents', id, 'sessions')
    return realpathSync(sessions) === sessions ? id : null
  } catch {
    return null
  }
}

export function destinations(db: Database.Database, workspace: number, thread: number) {
  const shared = resolveSharedRuntimeWorkspaceId() === workspace ? threadGateway(db) : null
  const bindings = db
    .prepare(
      `SELECT a.id,a.runtime_type,a.session_key FROM agents a
    JOIN chat_members m ON m.actor='a'||a.id WHERE m.thread=? AND a.workspace_id=?`,
    )
    .all(thread, workspace) as (Binding & { id: number })[]
  return Object.fromEntries(bindings.map((a) => ['a' + a.id, shared ? runtimeFor(a, shared.state) : null]))
}

// Only correlated, cumulative assistant snapshots are retained. Tool input,
// names, output and raw gateway errors never enter the thread or event bus.
export async function deliver(db: Database.Database, workspace: number, id: number, expected?: string) {
  const turn = db
    .prepare(
      `SELECT x.body,x.thread,a.session_key,a.runtime_type FROM chat_turns x
    JOIN chat_threads t ON x.thread=t.id LEFT JOIN agents a ON 'a'||a.id=x.recipient AND a.workspace_id=t.workspace
    WHERE x.id=? AND t.workspace=? AND x.state='queued'`,
    )
    .get(id, workspace) as
    { body: string; thread: number; session_key: string | null; runtime_type: string | null } | undefined
  if (!turn) return
  const stop = (state: string) =>
    db
      .prepare(
        "UPDATE chat_turns SET state=? WHERE id=? AND state IN ('queued','sending','accepted','streaming')",
      )
      .run(state, id)
  const gateway = threadGateway(db)
  if (
    !gateway ||
    resolveSharedRuntimeWorkspaceId() !== workspace ||
    (turn.runtime_type && turn.runtime_type !== 'openclaw')
  )
    return stop('unsupported')
  // A registered session binds the runtime id. Never share its prior context
  // with a different operator, roster or workspace.
  const runtime = runtimeFor(turn, gateway.state)
  if (expected && expected !== runtime) return stop('offline')
  if (turn.session_key && !runtime) return stop('unsupported')
  const sessionKey = runtime ? `agent:${runtime}:mc-thread:${workspace}:${turn.thread}` : null
  if (!sessionKey) return stop('offline')
  if (scanForInjection(turn.body, { context: 'prompt' }).matches.some((m) => m.severity === 'critical'))
    return stop('blocked')
  if (
    !db
      .prepare("UPDATE chat_turns SET state='sending',lease=unixepoch()+120 WHERE id=? AND state='queued'")
      .run(id).changes
  )
    return
  let run = ''
  let seq = -1
  try {
    await callOpenClawGateway(
      'chat.send',
      {
        sessionKey,
        message: `[Mission Control thread ${turn.thread}, turn ${id}]\n${turn.body}`,
        deliver: false,
        idempotencyKey: 'mc-thread-' + workspace + '-' + id,
      },
      90000,
      {
        threadGateway: { port: gateway.port, token: gateway.token },
        observe(event, raw) {
          const parsed = frame.safeParse(raw)
          if (!parsed.success) return false
          const data = parsed.data
          if (event === 'response') {
            if (!['started', 'ok', 'accepted', 'in_flight'].includes(data.status || '') || !data.runId) {
              stop('unknown')
              return true
            }
            run = data.runId
            db.prepare("UPDATE chat_turns SET run=?,state='accepted' WHERE id=?").run(run, id)
            return false
          }
          if (!run || data.runId !== run || (data.sessionKey && data.sessionKey !== sessionKey)) return false
          if (event === 'agent' && data.stream === 'tool' && data.data?.phase === 'start') {
            db.prepare("UPDATE chat_turns SET tools=tools+1,state='streaming' WHERE id=?").run(id)
          }
          if (event !== 'chat' || (data.seq !== undefined && data.seq <= seq)) return false
          if (data.seq !== undefined) seq = data.seq
          if (data.state === 'error' || data.state === 'aborted') {
            stop('interrupted')
            return true
          }
          const content = data.message?.content
          const text =
            typeof content === 'string'
              ? content
              : content
                  ?.filter((c) => c.type === 'text')
                  .map((c) => c.text)
                  .join('')
          const final = data.state === 'final'
          if (text)
            db.prepare('UPDATE chat_turns SET reply=?,state=? WHERE id=?').run(
              redactSecrets(text.slice(0, 32000)),
              final ? 'replied' : 'streaming',
              id,
            )
          else if (final) stop('delivered')
          return final
        },
      },
    )
  } catch {
    stop('unknown')
  }
}
