import { NextRequest, NextResponse } from 'next/server';
import { getDatabase, Task, db_helpers } from '@/lib/db';
import { eventBus } from '@/lib/event-bus';
import { requireRole } from '@/lib/auth';
import { denyDispatchMetadataChange } from '@/lib/enforcement/dispatch-metadata';
import { mutationLimiter } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { validateBody, createTaskSchema, bulkUpdateTaskStatusSchema } from '@/lib/validation';
import { resolveMentionRecipients } from '@/lib/mentions';
import { normalizeTaskCreateStatus, resolveTaskAssignee } from '@/lib/task-status';
import { reconcileDeferredTaskCompletions } from '@/lib/task-dispatch';
import { pushTaskToGitHub, syncTaskOutbound } from '@/lib/github-sync-engine';
import { pushTaskToGnap } from '@/lib/gnap-sync';
import { config } from '@/lib/config';
import { isConfinedAgent, requireAgentTaskAccess, requireWorkspaceId } from '@/lib/enforcement/workspace-scope';

function formatTicketRef(prefix?: string | null, num?: number | null): string | undefined {
  if (!prefix || typeof num !== 'number' || !Number.isFinite(num) || num <= 0) return undefined
  return `${prefix}-${String(num).padStart(3, '0')}`
}

function mapTaskRow(task: any): Task & { tags: string[]; metadata: Record<string, unknown> } {
  return {
    ...task,
    tags: task.tags ? JSON.parse(task.tags) : [],
    metadata: task.metadata ? JSON.parse(task.metadata) : {},
    ticket_ref: formatTicketRef(task.project_prefix, task.project_ticket_no),
  }
}

function resolveProjectId(db: ReturnType<typeof getDatabase>, workspaceId: number, requestedProjectId?: number): number {
  if (typeof requestedProjectId === 'number' && Number.isFinite(requestedProjectId)) {
    const project = db.prepare(`
      SELECT id FROM projects
      WHERE id = ? AND workspace_id = ? AND status = 'active'
      LIMIT 1
    `).get(requestedProjectId, workspaceId) as { id: number } | undefined
    if (project) return project.id
  }

  const fallback = db.prepare(`
    SELECT id FROM projects
    WHERE workspace_id = ? AND status = 'active'
    ORDER BY CASE WHEN slug = 'general' THEN 0 ELSE 1 END, id ASC
    LIMIT 1
  `).get(workspaceId) as { id: number } | undefined

  if (!fallback) {
    throw new Error('No active project available in workspace')
  }
  return fallback.id
}

function hasAegisApproval(db: ReturnType<typeof getDatabase>, taskId: number, workspaceId: number): boolean {
  const review = db.prepare(`
    SELECT status FROM quality_reviews
    WHERE task_id = ? AND reviewer = 'aegis' AND workspace_id = ?
    ORDER BY created_at DESC
    LIMIT 1
  `).get(taskId, workspaceId) as { status?: string } | undefined
  return review?.status === 'approved'
}

/**
 * GET /api/tasks - List all tasks with optional filtering
 * Query params: status, assigned_to, priority, project_id, project_group, limit, offset
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer');
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const db = getDatabase();
    const wsResult = requireWorkspaceId(auth.user);
    if (!('workspaceId' in wsResult)) return wsResult.response;
    const { workspaceId } = wsResult;
    const { searchParams } = new URL(request.url);

    // Parse query parameters
    const status = searchParams.get('status');
    const assigned_to = searchParams.get('assigned_to');
    const priority = searchParams.get('priority');
    const projectIdParam = Number.parseInt(searchParams.get('project_id') || '', 10);
    const projectGroup = searchParams.get('project_group')?.trim() || null;
    const ungroupedProjectGroup = searchParams.get('project_group_ungrouped') === '1';
    if (projectGroup && projectGroup.length > 64) {
      return NextResponse.json({ error: 'Project group must be 64 characters or fewer' }, { status: 400 });
    }
    if (projectGroup && ungroupedProjectGroup) {
      return NextResponse.json({ error: 'Choose either project_group or project_group_ungrouped' }, { status: 400 });
    }
    const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 200);
    const offset = parseInt(searchParams.get('offset') || '0');

    try {
      await reconcileDeferredTaskCompletions({ workspaceId, limit: 5 })
    } catch (err) {
      logger.warn({ err }, 'Deferred task reconciliation failed during task list read')
    }
    
    // Build dynamic query
    let query = `
      SELECT t.*, p.name as project_name, p.group_name as project_group, p.ticket_prefix as project_prefix,
        (SELECT COUNT(*) FROM comments c WHERE c.task_id = t.id AND c.workspace_id = t.workspace_id) as comment_count
      FROM tasks t
      LEFT JOIN projects p
        ON p.id = t.project_id AND p.workspace_id = t.workspace_id
      WHERE t.workspace_id = ?
    `;
    const params: any[] = [workspaceId];
    
    if (status) {
      query += ' AND t.status = ?';
      params.push(status);
    }
    
    // Agent keys (non-admin) may only list their own tasks
    const agentScope = auth.user.agent_name && auth.user.role !== 'admin'
      ? auth.user.agent_name
      : null;

    if (agentScope) {
      query += ' AND t.assigned_to = ?';
      params.push(agentScope);
    } else if (assigned_to) {
      query += ' AND t.assigned_to = ?';
      params.push(assigned_to);
    }

    if (priority) {
      query += ' AND t.priority = ?';
      params.push(priority);
    }

    if (Number.isFinite(projectIdParam)) {
      query += ' AND t.project_id = ?';
      params.push(projectIdParam);
    }

    if (ungroupedProjectGroup) {
      query += " AND (p.group_name IS NULL OR TRIM(p.group_name) = '')";
    } else if (projectGroup) {
      query += ' AND TRIM(p.group_name) = ?';
      params.push(projectGroup);
    }
    
    query += ' ORDER BY t.created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);
    
    const stmt = db.prepare(query);
    const tasks = stmt.all(...params) as Task[];
    
    // Parse JSON fields
    const tasksWithParsedData = tasks.map(mapTaskRow);
    
    // Get total count for pagination
    let countQuery = `SELECT COUNT(*) as total
      FROM tasks t
      LEFT JOIN projects p ON p.id = t.project_id AND p.workspace_id = t.workspace_id
      WHERE t.workspace_id = ?`;
    const countParams: any[] = [workspaceId];
    if (status) {
      countQuery += ' AND t.status = ?';
      countParams.push(status);
    }
    if (agentScope) {
      countQuery += ' AND t.assigned_to = ?';
      countParams.push(agentScope);
    } else if (assigned_to) {
      countQuery += ' AND t.assigned_to = ?';
      countParams.push(assigned_to);
    }
    if (priority) {
      countQuery += ' AND t.priority = ?';
      countParams.push(priority);
    }
    if (Number.isFinite(projectIdParam)) {
      countQuery += ' AND t.project_id = ?';
      countParams.push(projectIdParam);
    }
    if (ungroupedProjectGroup) {
      countQuery += " AND (p.group_name IS NULL OR TRIM(p.group_name) = '')";
    } else if (projectGroup) {
      countQuery += ' AND TRIM(p.group_name) = ?';
      countParams.push(projectGroup);
    }
    const countRow = db.prepare(countQuery).get(...countParams) as { total: number };

    return NextResponse.json({ tasks: tasksWithParsedData, total: countRow.total, page: Math.floor(offset / limit) + 1, limit });
  } catch (error) {
    logger.error({ err: error }, 'GET /api/tasks error');
    return NextResponse.json({ error: 'Failed to fetch tasks' }, { status: 500 });
  }
}

/**
 * POST /api/tasks - Create a new task
 */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'operator');
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const rateCheck = mutationLimiter(request);
  if (rateCheck) return rateCheck;

  try {
    const db = getDatabase();
    const wsResult = requireWorkspaceId(auth.user);
    if (!('workspaceId' in wsResult)) return wsResult.response;
    const { workspaceId } = wsResult;
    const validated = await validateBody(request, createTaskSchema);
    if ('error' in validated) return validated.error;
    const body = validated.data;

    const metadataDeny = denyDispatchMetadataChange(auth.user, body.metadata)
    if (metadataDeny) return metadataDeny
    if (body.status === 'done' && isConfinedAgent(auth.user)) {
      return NextResponse.json({ error: 'Aegis approval is required to move task to done.' }, { status: 403 })
    }

    const user = auth.user
    const actor = user.display_name || user.username || 'system'
    const {
      title,
      description,
      status,
      priority = 'medium',
      project_id,
      assigned_to,
      due_date,
      estimated_hours,
      actual_hours,
      outcome,
      error_message,
      resolution,
      feedback_rating,
      feedback_notes,
      retry_count = 0,
      completed_at,
      tags = [],
      metadata = {}
    } = body;

    // Auto-route unassigned tasks to the configured coordinator agent, if any
    // (issue #663). Opt-in via MC_COORDINATOR_AGENT; when unset, tasks created
    // without an assignee stay unassigned (config.coordinatorAgent === '').
    const finalAssignedTo = resolveTaskAssignee(assigned_to, config.coordinatorAgent)

    const normalizedStatus = normalizeTaskCreateStatus(status, finalAssignedTo)

    // Resolve project_id for the task
    const resolvedProjectId = resolveProjectId(db, workspaceId, project_id)
    
    const now = Math.floor(Date.now() / 1000);
    const mentionResolution = resolveMentionRecipients(description || '', db, workspaceId);
    if (mentionResolution.unresolved.length > 0) {
      return NextResponse.json({
        error: `Unknown mentions: ${mentionResolution.unresolved.map((m) => `@${m}`).join(', ')}`,
        missing_mentions: mentionResolution.unresolved
      }, { status: 400 });
    }

    const resolvedCompletedAt = completed_at ?? (normalizedStatus === 'done' ? now : null)

    const createTaskTx = db.transaction(() => {
      db.prepare(`
        UPDATE projects
        SET ticket_counter = ticket_counter + 1, updated_at = unixepoch()
        WHERE id = ? AND workspace_id = ?
      `).run(resolvedProjectId, workspaceId)
      const row = db.prepare(`
        SELECT ticket_counter FROM projects
        WHERE id = ? AND workspace_id = ?
      `).get(resolvedProjectId, workspaceId) as { ticket_counter: number } | undefined
      if (!row || !row.ticket_counter) throw new Error('Failed to allocate project ticket number')

      const insertStmt = db.prepare(`
        INSERT INTO tasks (
          title, description, status, priority, project_id, project_ticket_no, assigned_to, created_by,
          created_at, updated_at, due_date, estimated_hours, actual_hours,
          outcome, error_message, resolution, feedback_rating, feedback_notes, retry_count, completed_at,
          tags, metadata, workspace_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)

      const dbResult = insertStmt.run(
        title,
        description,
        normalizedStatus,
        priority,
        resolvedProjectId,
        row.ticket_counter,
        finalAssignedTo,
        actor,
        now,
        now,
        due_date,
        estimated_hours,
        actual_hours,
        outcome,
        error_message,
        resolution,
        feedback_rating,
        feedback_notes,
        retry_count,
        resolvedCompletedAt,
        JSON.stringify(tags),
        JSON.stringify(metadata),
        workspaceId
      )
      return Number(dbResult.lastInsertRowid)
    })

    const taskId = createTaskTx()
    
    // Log activity
    db_helpers.logActivity('task_created', 'task', taskId, actor, `Created task: ${title}`, {
      title,
      status: normalizedStatus,
      priority,
      assigned_to: finalAssignedTo,
      ...(outcome ? { outcome } : {})
    }, workspaceId);

    if (actor) {
      db_helpers.ensureTaskSubscription(taskId, actor, workspaceId)
    }

    for (const recipient of mentionResolution.recipients) {
      db_helpers.ensureTaskSubscription(taskId, recipient, workspaceId);
      if (recipient === actor) continue;
      db_helpers.createNotification(
        recipient,
        'mention',
        'You were mentioned in a task description',
        `${actor} mentioned you in task "${title}"`,
        'task',
        taskId,
        workspaceId
      );
    }

    // Create notification if assigned (including coordinator auto-routing)
    if (finalAssignedTo) {
      db_helpers.ensureTaskSubscription(taskId, finalAssignedTo, workspaceId)
      db_helpers.createNotification(
        finalAssignedTo,
        'assignment',
        'Task Assigned',
        `You have been assigned to task: ${title}`,
        'task',
        taskId,
        workspaceId
      );
    }
    
    // Fetch the created task
    const createdTask = db.prepare(`
      SELECT t.*, p.name as project_name, p.group_name as project_group, p.ticket_prefix as project_prefix
      FROM tasks t
      LEFT JOIN projects p
        ON p.id = t.project_id AND p.workspace_id = t.workspace_id
      WHERE t.id = ? AND t.workspace_id = ?
    `).get(taskId, workspaceId) as Task;
    const parsedTask = mapTaskRow(createdTask);

    // Fire-and-forget outbound GitHub sync for new tasks
    if (parsedTask.project_id) {
      const project = db.prepare(`
        SELECT id, github_repo, github_sync_enabled FROM projects
        WHERE id = ? AND workspace_id = ?
      `).get(parsedTask.project_id, workspaceId) as any
      if (project?.github_sync_enabled && project?.github_repo) {
        pushTaskToGitHub(parsedTask, project).catch(err =>
          logger.error({ err, taskId }, 'Outbound GitHub sync failed for new task')
        )
      }
    }

    // Fire-and-forget GNAP sync for new tasks
    if (config.gnap.enabled && config.gnap.autoSync) {
      try { pushTaskToGnap(parsedTask as any, config.gnap.repoPath) }
      catch (err) { logger.warn({ err, taskId }, 'GNAP sync failed for new task') }
    }

    // Broadcast to SSE clients
    eventBus.broadcast('task.created', { ...parsedTask, workspace_id: workspaceId });

    return NextResponse.json({ task: parsedTask }, { status: 201 });
  } catch (error) {
    logger.error({ err: error }, 'POST /api/tasks error');
    return NextResponse.json({ error: 'Failed to create task' }, { status: 500 });
  }
}

/**
 * PUT /api/tasks - Update multiple tasks (for drag-and-drop status changes)
 */
export async function PUT(request: NextRequest) {
  const auth = requireRole(request, 'operator');
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const rateCheck = mutationLimiter(request);
  if (rateCheck) return rateCheck;

  try {
    const db = getDatabase();
    const wsResult = requireWorkspaceId(auth.user);
    if (!('workspaceId' in wsResult)) return wsResult.response;
    const { workspaceId } = wsResult;
    const validated = await validateBody(request, bulkUpdateTaskStatusSchema);
    if ('error' in validated) return validated.error;
    const { tasks } = validated.data;

    const now = Math.floor(Date.now() / 1000);

    const updateStmt = db.prepare(`
      UPDATE tasks
      SET status = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?
    `);
    const updateDoneStmt = db.prepare(`
      UPDATE tasks
      SET status = ?, updated_at = ?, completed_at = COALESCE(completed_at, ?)
      WHERE id = ? AND workspace_id = ?
    `);

    const actor = auth.user.username
    // Only tasks that exist in this workspace are updated, counted and broadcast.
    const updatedTasks: typeof tasks = []

    if (isConfinedAgent(auth.user)) {
      const ownerStmt = db.prepare('SELECT assigned_to FROM tasks WHERE id = ? AND workspace_id = ?')
      for (const task of tasks) {
        const row = ownerStmt.get(task.id, workspaceId) as { assigned_to: string | null } | undefined
        if (!row) continue
        const taskDeny = requireAgentTaskAccess(auth.user, row.assigned_to)
        if (taskDeny) return taskDeny
      }
    }

    const transaction = db.transaction((tasksToUpdate: any[]) => {
      for (const task of tasksToUpdate) {
        const oldTask = db.prepare('SELECT * FROM tasks WHERE id = ? AND workspace_id = ?').get(task.id, workspaceId) as Task;
        if (!oldTask) continue;
        updatedTasks.push(task)

        if (task.status === 'done' && !hasAegisApproval(db, task.id, workspaceId)) {
          throw new Error(`Aegis approval required for task ${task.id}`)
        }

        if (task.status === 'done') {
          updateDoneStmt.run(task.status, now, now, task.id, workspaceId);
        } else {
          updateStmt.run(task.status, now, task.id, workspaceId);
        }

        // Log status change if different
        if (oldTask && oldTask.status !== task.status) {
          db_helpers.logActivity(
            'task_updated',
            'task',
            task.id,
            actor,
            `Task moved from ${oldTask.status} to ${task.status}`,
            { oldStatus: oldTask.status, newStatus: task.status },
            workspaceId
          );
        }
      }
    });
    
    transaction(tasks);

    // Broadcast status changes to SSE clients + outbound sync
    for (const task of updatedTasks) {
      eventBus.broadcast('task.status_changed', {
        workspace_id: workspaceId,
        id: task.id,
        status: task.status,
        updated_at: Math.floor(Date.now() / 1000),
      });

      // Fire-and-forget outbound sync (GitHub + GNAP)
      const fullTask = db.prepare('SELECT * FROM tasks WHERE id = ? AND workspace_id = ?').get(task.id, workspaceId) as Task | undefined;
      if (fullTask) {
        syncTaskOutbound(fullTask as any, workspaceId);
      }
    }

    return NextResponse.json({ success: true, updated: updatedTasks.length });
  } catch (error) {
    logger.error({ err: error }, 'PUT /api/tasks error');
    const message = error instanceof Error ? error.message : 'Failed to update tasks'
    if (message.includes('Aegis approval required')) {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    return NextResponse.json({ error: 'Failed to update tasks' }, { status: 500 });
  }
}
