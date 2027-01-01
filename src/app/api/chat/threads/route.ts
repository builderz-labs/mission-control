import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireRole } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { isConfinedAgent } from '@/lib/enforcement/workspace-scope'
import { mutationLimiter, execApprovalLimiter } from '@/lib/rate-limit'
import {
  check,
  member,
  decide,
  history,
  identity,
  inbox,
  openThread,
  save,
  seen,
  recover,
  ThreadError,
} from '@/lib/thread-store'
import { deliver, destinations } from '@/lib/thread-delivery'

const id = z.number().int().positive().safe()
const query = z.object({
  nonce: z.string().uuid().optional(),
  thread: z.coerce.number().int().positive().optional(),
  before: z.coerce.number().int().positive().optional(),
  after: z.coerce.number().int().nonnegative().optional(),
})
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('open'), agents: z.array(id).min(1).max(8) }).strict(),
  z
    .object({
      action: z.literal('send'),
      thread: id,
      recipient: z.string().regex(/^[ua][1-9]\d*$/),
      body: z.string().trim().min(1).max(6000),
      nonce: z.string().uuid(),
      parent: id.optional(),
      gateway: z.boolean(),
      destination: z.string().optional(),
    })
    .strict(),
  z.object({ action: z.literal('read'), thread: id, ids: z.array(id).min(1).max(100), cursor: id }).strict(),
  z
    .object({
      action: z.enum(['approve', 'deny', 'retry']),
      thread: id,
      id,
      seq: id,
      destination: z.string().optional(),
    })
    .strict(),
])

function failure(error: unknown) {
  return NextResponse.json(
    { error: error instanceof ThreadError ? error.message : 'Thread request failed' },
    { status: error instanceof ThreadError ? 403 : 500 },
  )
}

export function GET(request: NextRequest) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const parsed = query.safeParse(Object.fromEntries(request.nextUrl.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 })
  const { thread, before, after, nonce } = parsed.data
  try {
    const db = getDatabase()
    const user = auth.user
    if (thread) recover(db, user, thread)
    const data = db.transaction(() => ({
      actor: identity(user),
      threads: inbox(db, user),
      ...(thread
        ? {
            ...history(db, user, thread, before, after),
            receipt: nonce
              ? (
                  db
                    .prepare('SELECT id FROM chat_turns WHERE thread=? AND sender=? AND nonce=?')
                    .get(thread, identity(user), nonce) as { id: number } | undefined
                )?.id
              : undefined,
            destinations:
              isConfinedAgent(user) || user.agent_id ? {} : destinations(db, user.workspace_id, thread),
          }
        : {}),
    }))()
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    return failure(error)
  }
}

export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const parsed = command.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid thread request' }, { status: 400 })
  const input = parsed.data
  const user = auth.user
  // Even an admin-scoped agent key can only acknowledge or reply within its own threads.
  const agent = isConfinedAgent(user) || Boolean(user.agent_id)
  if (agent && input.action !== 'read' && input.action !== 'send') {
    return NextResponse.json({ error: 'Human operator required' }, { status: 403 })
  }
  const limited =
    input.action === 'approve' || input.action === 'deny'
      ? execApprovalLimiter(user.workspace_id + ':' + user.id)
      : mutationLimiter(request)
  if (limited) return limited
  try {
    const db = getDatabase()
    const result = db
      .transaction(() => {
        if (input.action === 'open') return { thread: openThread(db, user, input.agents) }
        if (input.action === 'read') {
          seen(db, user, input.thread, input.ids, input.cursor)
          return { ok: true }
        }
        if (
          (input.action === 'send' && input.gateway && !agent) ||
          input.action === 'approve' ||
          input.action === 'retry'
        ) {
          check(member(db, user, input.thread).startsWith('u'))
          const recipient =
            input.action === 'send'
              ? input.recipient
              : (
                  db
                    .prepare('SELECT recipient FROM chat_turns WHERE id=? AND thread=?')
                    .get(input.id, input.thread) as { recipient: string } | undefined
                )?.recipient
          check(
            recipient &&
              input.destination &&
              destinations(db, user.workspace_id, input.thread)[recipient] === input.destination,
            'Delivery destination unavailable or changed',
          )
        }
        if (input.action === 'send') {
          const { id, fresh } = save(db, user, input)
          return { id, dispatch: fresh && input.gateway && !agent, target: input.destination }
        }
        member(db, user, input.thread)
        check(
          db
            .prepare('SELECT 1 FROM chat_changes WHERE thread=? AND turn=? AND seq=?')
            .get(input.thread, input.id, input.seq),
          'Message changed. Review before deciding.',
        )
        decide(db, user, input.thread, input.id, input.action)
        return { id: input.id, dispatch: input.action !== 'deny', target: input.destination }
      })
      .immediate()
    if (result.dispatch && result.id) await deliver(db, user.workspace_id, result.id, result.target)
    return NextResponse.json({ thread: result.thread, id: result.id, ok: true })
  } catch (error) {
    return failure(error)
  }
}
