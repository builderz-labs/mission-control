import type { User } from '@/lib/auth'
import { getDatabase } from '@/lib/db'
import { eventBelongsToWorkspace, type ServerEvent } from '@/lib/event-bus'
import { isConfinedAgent } from './workspace-scope'

type ConfinedUser = User & { agent_name: string }

function matchesAgent(user: ConfinedUser, value: unknown): boolean {
  if (value === undefined || value === null) return false
  return value === user.agent_name
    || (user.agent_id != null && String(value) === String(user.agent_id))
}

function isOwnTask(user: ConfinedUser, data: Record<string, unknown>, workspaceId: number): boolean {
  if (data.assigned_to !== undefined) return data.assigned_to === user.agent_name
  // Status-only events omit the assignee. A failed lookup must not throw into
  // the code that broadcast the event.
  try {
    const row = getDatabase()
      .prepare('SELECT assigned_to FROM tasks WHERE id = ? AND workspace_id = ?')
      .get(data.id, workspaceId) as { assigned_to?: string | null } | undefined
    return row?.assigned_to === user.agent_name
  } catch {
    return false
  }
}

/**
 * Decide whether an SSE client may receive an event. Shared by every stream so
 * they cannot drift apart. Fails closed: events without a workspace are never
 * delivered, and confined agents receive only event types listed here.
 */
export function canReceiveEvent(user: User, event: ServerEvent): boolean {
  const workspaceId = user.workspace_id ?? 1
  if (!eventBelongsToWorkspace(event, workspaceId)) return false
  if (!isConfinedAgent(user)) return true

  const { type, data } = event
  if (type.startsWith('run.')) return matchesAgent(user, data.agent_id)
  if (type.startsWith('task.')) return isOwnTask(user, data, workspaceId)
  if (type.startsWith('connection.')) return matchesAgent(user, data.agent_id)
  if (type.startsWith('agent.')) {
    return data.name !== undefined ? data.name === user.agent_name : matchesAgent(user, data.id)
  }
  if (type === 'notification.created') return data.recipient === user.agent_name
  if (type.startsWith('chat.')) {
    return data.from_agent === user.agent_name || data.to_agent === user.agent_name
  }
  if (type === 'activity.created') return data.actor === user.agent_name
  return false
}
