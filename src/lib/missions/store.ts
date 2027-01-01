import { eventBus, type WorkspaceEventData } from '../event-bus'
import type Database from 'better-sqlite3'
import { planSchema, readySteps, type Command, type Mission, type Plan, type Resource, type TaskLink } from './plan'

type DB = Database.Database
type Row = Pick<Mission, 'id' | 'version' | 'revision' | 'goal' | 'status' | 'approved_by' | 'approved_at' | 'updated_at'> & { plan: string }

export class MissionConflict extends Error {}

export function resources(db: DB, workspace: number) {
  return {
    projects: db.prepare("SELECT id,name FROM projects WHERE workspace_id=? AND status='active' ORDER BY name").all(workspace) as Resource[],
    agents: db.prepare('SELECT id,name FROM agents WHERE workspace_id=? AND hidden=0 ORDER BY name').all(workspace) as Resource[],
  }
}

function validateResources(db: DB, workspace: number, plan: Plan, checkAgents = true) {
  const { projects, agents } = resources(db, workspace)
  const matches = (item: Resource) => (row: Resource) => row.id === item.id && row.name === item.name
  if (!projects.some(matches(plan.project)) || checkAgents && plan.steps.some(s => s.agent && !agents.some(matches(s.agent)))) {
    throw new MissionConflict('Project or agent unavailable. Refresh and revise the plan.')
  }
}

export function readMissions(db: DB, workspace: number, id?: number): Mission[] {
  const rows = db.prepare(`SELECT id,version,revision,goal,status,approved_by,approved_at,updated_at,plan
    FROM missions WHERE workspace_id=? AND (? IS NULL OR id=?)
    ORDER BY updated_at DESC,id DESC LIMIT 100`).all(workspace, id ?? null, id ?? null) as Row[]
  // Keep the link after deletion. Missing work must never count as ready to recreate.
  const links = db.prepare(`SELECT m.step_index,m.task_id,t.status,t.assigned_to
    FROM mission_tasks m LEFT JOIN tasks t ON t.id=m.task_id AND t.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.mission_id=? AND m.superseded_at IS NULL ORDER BY m.step_index`)
  return rows.map(row => {
    const plan = planSchema.parse(JSON.parse(row.plan))
    const tasks = links.all(workspace, row.id) as TaskLink[]
    const completed = tasks.filter(task => task.status === 'done').length
    const total = plan.steps.length
    return { ...row, plan, tasks, completed, total, status: completed === total ? 'completed' : row.status }
  })
}

function addReadyTasks(db: DB, workspace: number, actor: string, mission: Mission, recoveryId?: number) {
  const { plan, tasks, id } = mission
  let indices = readySteps(plan, tasks)
  if (recoveryId !== undefined) {
    const missing = tasks.find(t => t.task_id === recoveryId && t.status === null)
    if (!missing || !readySteps(plan, tasks.filter(t => t !== missing)).includes(missing.step_index)) {
      throw new MissionConflict('Only missing tasks with completed dependencies can be replaced.')
    }
    db.prepare(`UPDATE mission_tasks SET superseded_at=unixepoch()
      WHERE workspace_id=? AND mission_id=? AND task_id=? AND superseded_at IS NULL`).run(workspace, id, recoveryId)
    indices = [missing.step_index]
  }
  if (!indices.length) throw new MissionConflict('No steps are ready. Refresh task progress.')
  return indices.map(index => {
    const ticket = db.prepare(`UPDATE projects SET ticket_counter=ticket_counter+1,updated_at=unixepoch()
      WHERE workspace_id=? AND id=? AND status='active' RETURNING ticket_counter`)
      .get(workspace, plan.project.id) as { ticket_counter: number } | undefined
    if (!ticket) throw new MissionConflict('Pause and change the project before creating more tasks.')
    // Queue polling can claim even an unassigned inbox task. Backlog is manual only.
    const task = db.prepare(`INSERT INTO tasks
      (workspace_id,project_id,project_ticket_no,title,description,status,created_by)
      VALUES (?,?,?,?,?,'backlog',?)`)
      .run(workspace, plan.project.id, ticket.ticket_counter, plan.steps[index].title, plan.goal, actor)
    db.prepare('INSERT INTO mission_tasks(workspace_id,mission_id,step_index,task_id) VALUES (?,?,?,?)')
      .run(workspace, id, index, task.lastInsertRowid)
    const data = { mission_id: id, step_index: index, status: 'backlog' }
    const activity = db.prepare(`INSERT INTO activities(workspace_id,type,entity_type,entity_id,actor,description,data)
      VALUES (?,'task_created','task',?,?,?,?) RETURNING *`).get(workspace, task.lastInsertRowid, actor,
        `Created task: ${plan.steps[index].title}`, JSON.stringify(data)) as WorkspaceEventData
    const row = db.prepare('SELECT * FROM tasks WHERE workspace_id=? AND id=?')
      .get(workspace, task.lastInsertRowid) as WorkspaceEventData
    return { task: { ...row, tags: [], metadata: {} }, activity: { ...activity, data } }
  })
}

export function writeMission(db: DB, workspace: number, actor: string, command: Command) {
  let createdTasks: ReturnType<typeof addReadyTasks> = []
  const result = db.transaction(() => {
    let id: number
    if (command.action === 'create') {
      validateResources(db, workspace, command.plan)
      const created = db.prepare(`INSERT INTO missions(workspace_id,request_id,goal,plan)
        VALUES (?,?,?,?) ON CONFLICT(workspace_id,request_id) DO NOTHING`)
        .run(workspace, command.requestId, command.plan.goal, JSON.stringify(command.plan))
      if (!created.changes) throw new MissionConflict('Draft already saved. Refresh the mission list.')
      id = Number(created.lastInsertRowid)
    } else {
      id = command.id
      const [current] = readMissions(db, workspace, id)
      if (!current || command.version !== current.version || command.revision !== current.revision) {
        throw new MissionConflict('Mission unavailable or changed. Refresh before continuing.')
      }
      const { action } = command
      const allowed = {
        draft: ['edit', 'approve'], approved: ['edit', 'start'], active: ['pause', 'advance', 'recover'],
        paused: ['resume', 'edit'], completed: [],
      } satisfies Record<Mission['status'], string[]>
      const actions: string[] = allowed[current.status]
      if (!actions.includes(action)) throw new MissionConflict('Action unavailable in this state.')
      const plan = command.action === 'edit' ? command.plan : current.plan
      const started = current.tasks.length > 0
      if (started && action === 'edit' && JSON.stringify({ ...plan, project: current.plan.project }) !== JSON.stringify(current.plan)) {
        throw new MissionConflict('Only the project can change after tasks exist.')
      }
      if (action === 'edit' || action === 'approve' || action === 'start') validateResources(db, workspace, plan, !started)
      if ((action === 'start' && !started) || action === 'advance' || action === 'recover') {
        createdTasks = addReadyTasks(db, workspace, actor, current, command.action === 'recover' ? command.taskId : undefined)
      }
      const status = { edit: 'draft', approve: 'approved', start: 'active', pause: 'paused', resume: 'active', advance: 'active', recover: 'active' }[action]
      db.prepare(`UPDATE missions SET plan=?,goal=?,status=?,revision=revision+1,version=version+?,
        approved_by=?,approved_at=?,updated_at=unixepoch() WHERE workspace_id=? AND id=?`)
        .run(JSON.stringify(plan), plan.goal, status, Number(action === 'edit'),
          action === 'edit' ? null : action === 'approve' ? actor : current.approved_by,
          action === 'edit' ? null : action === 'approve' ? Math.floor(Date.now()/1000) : current.approved_at,
          workspace, id)
    }
    const [saved] = readMissions(db, workspace, id)
    db.prepare('INSERT INTO mission_events(workspace_id,mission_id,version,action,actor,plan_snapshot) VALUES (?,?,?,?,?,?)')
      .run(workspace, id, saved.version, command.action, actor, command.action === 'approve' ? JSON.stringify(saved.plan) : null)
    return saved
  }).immediate()
  for (const { task, activity } of createdTasks) {
    eventBus.broadcast('task.created', task)
    eventBus.broadcast('activity.created', activity)
  }
  return result
}
