import { NextRequest, NextResponse } from 'next/server';
import { getDatabase, db_helpers } from '@/lib/db';
import { requireRole } from '@/lib/auth';
import { agentHeartbeatLimiter } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { resolveTaskImplementationTarget } from '@/lib/task-routing';
import { requireAgentTaskAccess, isConfinedAgent, requireAgentSelfAccess, requireWorkspaceId } from '@/lib/enforcement/workspace-scope';

/**
 * GET /api/agents/[id]/heartbeat - Agent heartbeat check
 * 
 * Checks for:
 * - @mentions in recent comments
 * - Assigned tasks
 * - Recent activity feed items
 * 
 * Returns work items or "HEARTBEAT_OK" if nothing to do
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    const db = getDatabase();
    const resolvedParams = await params;
    const agentId = resolvedParams.id;
    const wsResult = requireWorkspaceId(auth.user);
    if (!('workspaceId' in wsResult)) return wsResult.response;
    const { workspaceId } = wsResult;

    // Agent key resource scoping: an agent key may only read its own heartbeat.
    const selfDeny = requireAgentSelfAccess(auth.user, agentId);
    if (selfDeny) return selfDeny;

    // Get agent by ID or name
    let agent: any;
    if (isNaN(Number(agentId))) {
      // Lookup by name
      agent = db.prepare('SELECT * FROM agents WHERE name = ? AND workspace_id = ?').get(agentId, workspaceId);
    } else {
      // Lookup by ID
      agent = db.prepare('SELECT * FROM agents WHERE id = ? AND workspace_id = ?').get(Number(agentId), workspaceId);
    }

    if (!agent) {
      return NextResponse.json({ error: 'Agent not found' }, { status: 404 });
    }
    
    const workItems: any[] = [];
    const now = Math.floor(Date.now() / 1000);
    const fourHoursAgo = now - (4 * 60 * 60); // Check last 4 hours

    // @mentions are intentionally NOT queried from the `comments` table here.
    // Comment creation already emits an acknowledgeable `mention`-type row in
    // `notifications` (see POST /api/tasks/[id]/comments), which is surfaced by
    // the unread-notifications work item below. The old standalone query used
    // only a 4h time filter with no read-state, so it returned the same mentions
    // on every poll for 4 hours (issue #662). Acknowledging a mention is now a
    // matter of marking its notification read (POST handler / notifications API).

    // 2. Check for assigned tasks
    const assignedTasks = db.prepare(`
      SELECT * FROM tasks 
      WHERE assigned_to = ?
      AND workspace_id = ?
      AND status IN ('assigned', 'in_progress')
      ORDER BY priority DESC, created_at ASC
      LIMIT 10
    `).all(agent.name, workspaceId) as any[];

    if (assignedTasks.length > 0) {
      workItems.push({
        type: 'assigned_tasks',
        count: assignedTasks.length,
        items: assignedTasks.map((t: any) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          due_date: t.due_date,
          ...resolveTaskImplementationTarget(t),
        }))
      });
    }
    
    // 3. Check for unread notifications
    const notifications = db_helpers.getUnreadNotifications(agent.name, workspaceId);
    
    if (notifications.length > 0) {
      workItems.push({
        type: 'notifications',
        count: notifications.length,
        items: notifications.slice(0, 5).map(n => ({
          id: n.id,
          type: n.type,
          title: n.title,
          message: n.message,
          created_at: n.created_at
        }))
      });
    }
    
    // 4. Check for urgent activities that might need attention
    // The name match also hits other agents' tasks, so agent keys get only
    // activity on tasks assigned to them.
    const ownOnly = isConfinedAgent(auth.user) ? [workspaceId, auth.user.agent_name] : [];
    const urgentActivities = db.prepare(`
      SELECT * FROM activities 
      WHERE type IN ('task_created', 'task_assigned', 'high_priority_alert')
      AND workspace_id = ?
      AND created_at > ?
      AND description LIKE ?${ownOnly.length
        ? " AND entity_type = 'task' AND entity_id IN (SELECT id FROM tasks WHERE workspace_id = ? AND assigned_to = ?)"
        : ''}
      ORDER BY created_at DESC
      LIMIT 5
    `).all(workspaceId, fourHoursAgo, `%${agent.name}%`, ...ownOnly);
    
    if (urgentActivities.length > 0) {
      workItems.push({
        type: 'urgent_activities',
        count: urgentActivities.length,
        items: urgentActivities.map((a: any) => ({
          id: a.id,
          type: a.type,
          description: a.description,
          created_at: a.created_at
        }))
      });
    }
    
    // Update agent last_seen and status to show heartbeat activity
    db_helpers.updateAgentStatus(agent.name, 'idle', 'Heartbeat check', workspaceId);
    
    // Log heartbeat activity
    db_helpers.logActivity(
      'agent_heartbeat',
      'agent',
      agent.id,
      agent.name,
      `Heartbeat check completed - ${workItems.length > 0 ? `${workItems.length} work items found` : 'no work items'}`,
      { workItemsCount: workItems.length, workItemTypes: workItems.map(w => w.type) },
      workspaceId
    );
    
    if (workItems.length === 0) {
      return NextResponse.json({
        status: 'HEARTBEAT_OK',
        agent: agent.name,
        checked_at: now,
        message: 'No work items found'
      });
    }
    
    return NextResponse.json({
      status: 'WORK_ITEMS_FOUND',
      agent: agent.name,
      checked_at: now,
      work_items: workItems,
      total_items: workItems.reduce((sum, item) => sum + item.count, 0)
    });
    
  } catch (error) {
    logger.error({ err: error }, 'GET /api/agents/[id]/heartbeat error');
    return NextResponse.json({ error: 'Failed to perform heartbeat check' }, { status: 500 });
  }
}

/**
 * POST /api/agents/[id]/heartbeat - Enhanced heartbeat
 *
 * Accepts optional body:
 * - connection_id: update direct_connections.last_heartbeat
 * - status: agent status override
 * - last_activity: activity description
 * - token_usage: { model, inputTokens, outputTokens, taskId? } for inline token reporting
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = requireRole(request, 'operator');
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const rateLimited = agentHeartbeatLimiter(request);
  if (rateLimited) return rateLimited;

  // Agent key resource scoping: an agent key may only update its own heartbeat.
  const routeParams = await params;
  const selfDeny = requireAgentSelfAccess(auth.user, routeParams.id);
  if (selfDeny) return selfDeny;

  let body: any = {};
  try {
    body = await request.json();
  } catch {
    // No body is fine — fall through to standard heartbeat
  }

  const { connection_id, token_usage } = body;
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const wsResult = requireWorkspaceId(auth.user);
  if (!('workspaceId' in wsResult)) return wsResult.response;
  const { workspaceId } = wsResult;

  // Update direct connection heartbeat if connection_id provided
  if (connection_id) {
    const ownOnly = isConfinedAgent(auth.user) ? [auth.user.agent_id ?? -1] : [];
    db.prepare('UPDATE direct_connections SET last_heartbeat = ?, updated_at = ? WHERE connection_id = ? AND status = ? AND workspace_id = ?' + (ownOnly.length ? ' AND agent_id = ?' : ''))
      .run(now, now, connection_id, 'connected', workspaceId, ...ownOnly);
  }

  // Inline token reporting
  let tokenRecorded = false;
  if (token_usage && token_usage.model && token_usage.inputTokens != null && token_usage.outputTokens != null) {
    const resolvedParams = await params;
    const agentId = resolvedParams.id;
    let agent: any;
    if (isNaN(Number(agentId))) {
      agent = db.prepare('SELECT * FROM agents WHERE name = ? AND workspace_id = ?').get(agentId, workspaceId);
    } else {
      agent = db.prepare('SELECT * FROM agents WHERE id = ? AND workspace_id = ?').get(Number(agentId), workspaceId);
    }

    if (agent) {
      const sessionId = `${agent.name}:cli`;
      const parsedTaskId =
        token_usage.taskId != null && Number.isFinite(Number(token_usage.taskId))
          ? Number(token_usage.taskId)
          : null

      let taskId: number | null = null
      if (parsedTaskId && parsedTaskId > 0) {
        const taskRow = db.prepare(
          'SELECT id, assigned_to FROM tasks WHERE id = ? AND workspace_id = ?'
        ).get(parsedTaskId, workspaceId) as { id?: number; assigned_to?: string | null } | undefined
        if (taskRow?.id && !requireAgentTaskAccess(auth.user, taskRow.assigned_to ?? null)) {
          taskId = taskRow.id
        } else {
          logger.warn({ taskId: parsedTaskId, workspaceId, agent: agent.name }, 'Ignoring token usage with unknown taskId')
        }
      }

      db.prepare(
        `INSERT INTO token_usage (model, session_id, input_tokens, output_tokens, created_at, workspace_id, task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        token_usage.model,
        sessionId,
        token_usage.inputTokens,
        token_usage.outputTokens,
        now,
        workspaceId,
        taskId
      );
      tokenRecorded = true;
    }
  }

  // Reuse GET logic for work-items check, then augment response
  const getResponse = await GET(request, { params });
  const getBody = await getResponse.json();

  return NextResponse.json({
    ...getBody,
    token_recorded: tokenRecorded,
  });
}
