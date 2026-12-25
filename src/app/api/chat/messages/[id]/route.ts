import { NextRequest, NextResponse } from 'next/server'
import { getDatabase, Message } from '@/lib/db'
import { requireRole } from '@/lib/auth'
import { isConfinedAgent } from '@/lib/enforcement/workspace-scope'
import { logger } from '@/lib/logger'

/**
 * GET /api/chat/messages/[id] - Get a single message
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    const db = getDatabase()
    const { id } = await params
    const workspaceId = auth.user.workspace_id ?? 1

    const message = db
      .prepare('SELECT * FROM messages WHERE id = ? AND workspace_id = ?')
      .get(parseInt(id), workspaceId) as Message | undefined

    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 })
    }
    if (isConfinedAgent(auth.user)
      && message.from_agent !== auth.user.agent_name
      && message.to_agent !== auth.user.agent_name) {
      return NextResponse.json({ error: 'Access denied: agent key may only access its own messages.' }, { status: 403 })
    }

    return NextResponse.json({
      message: {
        ...message,
        metadata: message.metadata ? JSON.parse(message.metadata) : null
      }
    })
  } catch (error) {
    logger.error({ err: error }, 'GET /api/chat/messages/[id] error')
    return NextResponse.json({ error: 'Failed to fetch message' }, { status: 500 })
  }
}

/**
 * PATCH /api/chat/messages/[id] - Mark message as read
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    const db = getDatabase()
    const { id } = await params
    const workspaceId = auth.user.workspace_id ?? 1
    const body = await request.json()

    const message = db
      .prepare('SELECT * FROM messages WHERE id = ? AND workspace_id = ?')
      .get(parseInt(id), workspaceId) as Message | undefined

    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 })
    }
    if (isConfinedAgent(auth.user)
      && message.from_agent !== auth.user.agent_name
      && message.to_agent !== auth.user.agent_name) {
      return NextResponse.json({ error: 'Access denied: agent key may only access its own messages.' }, { status: 403 })
    }

    if (body.read) {
      const now = Math.floor(Date.now() / 1000)
      db.prepare('UPDATE messages SET read_at = ? WHERE id = ? AND workspace_id = ?').run(now, parseInt(id), workspaceId)
    }

    const updated = db
      .prepare('SELECT * FROM messages WHERE id = ? AND workspace_id = ?')
      .get(parseInt(id), workspaceId) as Message

    return NextResponse.json({
      message: {
        ...updated,
        metadata: updated.metadata ? JSON.parse(updated.metadata) : null
      }
    })
  } catch (error) {
    logger.error({ err: error }, 'PATCH /api/chat/messages/[id] error')
    return NextResponse.json({ error: 'Failed to update message' }, { status: 500 })
  }
}
