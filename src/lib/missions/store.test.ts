import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eventBus } from '@/lib/event-bus'
import { runMigrations } from '@/lib/migrations'
import { MissionConflict, readMissions, writeMission } from './store'
import type { Plan } from './plan'

let db: InstanceType<typeof Database>
let project: { id: number; name: string }
let agent: { id: number; name: string }

const planFor = (p = project, a: typeof agent | null = agent): Plan => ({
  goal: 'Prepare a synthetic sample report',
  project: p,
  budgetUsd: null,
  steps: [
    { title: 'Collect sample data', agent: a, after: [] },
    { title: 'Write sample report', agent: null, after: [0] },
  ],
})

function save(plan = planFor(), requestId = '8aa4f65fc94448c78caf082dbe1fa102') {
  return writeMission(db, 1, 'operator-one', { action: 'create', plan, requestId })
}

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  db.prepare("INSERT INTO workspaces (id,slug,name,tenant_id) VALUES (2,'two','Two',1)").run()
  db.prepare("INSERT INTO projects(workspace_id,name,slug,ticket_prefix) VALUES (1,'Local','local','LOC')").run()
  db.prepare("INSERT INTO projects(workspace_id,name,slug,ticket_prefix) VALUES (2,'Private','private','PRV')").run()
  project = db.prepare("SELECT id,name FROM projects WHERE workspace_id=1 AND slug='local'").get() as typeof project
  agent = db.prepare("INSERT INTO agents(name,role,workspace_id) VALUES ('sample-agent','worker',1) RETURNING id,name").get() as typeof agent
  db.prepare("INSERT INTO agents(name,role,workspace_id) VALUES ('other-agent','worker',2)").run()
})

afterEach(() => db.close())

describe('mission store', () => {
  it('creates a draft and requires approval before start, with approval bound to the current version', () => {
    const draft = save()
    expect(draft.status).toBe('draft')
    expect(draft.tasks).toEqual([])

    const approved = writeMission(db, 1, 'reviewer', {
      action: 'approve', id: draft.id, version: draft.version, revision: draft.revision,
    })
    expect(approved.status).toBe('approved')
    expect(approved.approved_by).toBe('reviewer')
    expect(approved.version).toBe(draft.version)
    expect(approved.tasks).toEqual([])

    const edited = writeMission(db, 1, 'operator-two', {
      action: 'edit', id: approved.id, version: approved.version, revision: approved.revision,
      plan: { ...approved.plan, goal: 'Revised synthetic report' },
    })
    expect(edited.status).toBe('draft')
    expect(edited.version).toBe(approved.version + 1)
    expect(edited.approved_by).toBeNull()
    expect(edited.approved_at).toBeNull()
    expect(db.prepare("SELECT plan_snapshot FROM mission_events WHERE action='approve'").get())
      .toEqual({ plan_snapshot: JSON.stringify(approved.plan) })
    expect(() => writeMission(db, 1, 'reviewer', {
      action: 'start', id: edited.id, version: edited.version, revision: edited.revision,
    })).toThrow(MissionConflict)
    expect(edited.tasks).toHaveLength(0)
  })

  it('rejects project and agent references from another workspace', () => {
    const otherProject = db.prepare("SELECT id,name FROM projects WHERE workspace_id=2").get() as typeof project
    const otherAgent = db.prepare("SELECT id,name FROM agents WHERE workspace_id=2").get() as typeof agent
    expect(() => save(planFor(otherProject))).toThrow(MissionConflict)
    expect(() => save(planFor(project, otherAgent))).toThrow(MissionConflict)
    expect(readMissions(db, 2)).toEqual([])
  })

  it('scopes mission reads and versioned writes to the authenticated workspace', () => {
    const mission = save()
    expect(readMissions(db, 2, mission.id)).toEqual([])
    expect(() => writeMission(db, 2, 'other-operator', {
      action: 'approve', id: mission.id, version: mission.version, revision: mission.revision,
    })).toThrow(MissionConflict)
    expect(readMissions(db, 1, mission.id)[0].status).toBe('draft')
  })

  it('rejects stale replays after pause and allows the current revision to resume', () => {
    const draft = save()
    const approved = writeMission(db, 1, 'reviewer', {
      action: 'approve', id: draft.id, version: draft.version, revision: draft.revision,
    })
    const active = writeMission(db, 1, 'operator-one', {
      action: 'start', id: approved.id, version: approved.version, revision: approved.revision,
    })
    expect(active.status).toBe('active')
    expect(active.tasks).toHaveLength(1)
    const paused = writeMission(db, 1, 'operator-one', {
      action: 'pause', id: active.id, version: active.version, revision: active.revision,
    })
    expect(paused.status).toBe('paused')
    expect(() => writeMission(db, 1, 'operator-one', {
      action: 'advance', id: active.id, version: active.version, revision: active.revision,
    })).toThrow(MissionConflict)
    const resumed = writeMission(db, 1, 'operator-one', {
      action: 'resume', id: paused.id, version: paused.version, revision: paused.revision,
    })
    expect(resumed.status).toBe('active')
    expect(resumed.tasks).toHaveLength(1)
  })

  it('creates ready steps as unassigned backlog and creates the dependent step after completion', () => {
    const draft = save()
    const approved = writeMission(db, 1, 'reviewer', {
      action: 'approve', id: draft.id, version: draft.version, revision: draft.revision,
    })
    const started = writeMission(db, 1, 'operator-one', {
      action: 'start', id: approved.id, version: approved.version, revision: approved.revision,
    })
    expect(started.tasks.map(task => task.step_index)).toEqual([0])
    expect(started.tasks[0]).toMatchObject({ status: 'backlog', assigned_to: null })
    expect(db.prepare('SELECT assigned_to,status FROM tasks WHERE id=?').get(started.tasks[0].task_id))
      .toEqual({ assigned_to: null, status: 'backlog' })

    db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(started.tasks[0].task_id)
    db.prepare('UPDATE agents SET hidden=1 WHERE id=?').run(agent.id)
    const advanced = writeMission(db, 1, 'operator-one', {
      action: 'advance', id: started.id, version: started.version, revision: started.revision,
    })
    expect(advanced.tasks.map(task => task.step_index)).toEqual([0, 1])
    expect(advanced.tasks[1]).toMatchObject({ status: 'backlog', assigned_to: null })
    expect(db.prepare('SELECT ticket_counter FROM projects WHERE id=?').get(project.id)).toEqual({ ticket_counter: 2 })
  })

  it('does not recreate a missing linked task as if its dependency were ready', () => {
    const draft = save()
    const approved = writeMission(db, 1, 'reviewer', {
      action: 'approve', id: draft.id, version: draft.version, revision: draft.revision,
    })
    const started = writeMission(db, 1, 'operator-one', {
      action: 'start', id: approved.id, version: approved.version, revision: approved.revision,
    })
    db.prepare('DELETE FROM tasks WHERE id=?').run(started.tasks[0].task_id)
    expect(readMissions(db, 1, started.id)[0].tasks[0]).toMatchObject({ status: null, assigned_to: null })
    expect(() => writeMission(db, 1, 'operator-one', {
      action: 'advance', id: started.id, version: started.version, revision: started.revision,
    })).toThrow(/No steps are ready/)
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 })
    const recover = { action: 'recover', id: started.id, version: started.version,
      revision: started.revision, taskId: started.tasks[0].task_id } as const
    const events: unknown[] = []
    const capture = (event: unknown) => events.push(event)
    eventBus.on('server-event', capture)
    const recovered = writeMission(db, 1, 'operator-one', recover)
    eventBus.off('server-event', capture)
    expect(recovered.tasks).toHaveLength(1)
    expect(recovered.tasks[0].task_id).not.toBe(recover.taskId)
    expect(events).toMatchObject([{ type: 'task.created', data: { workspace_id: 1, status: 'backlog' } },
      { type: 'activity.created', data: { workspace_id: 1, type: 'task_created' } }])
    expect(() => writeMission(db, 1, 'operator-one', recover)).toThrow(MissionConflict)
    expect(db.prepare('SELECT count(*) AS n FROM mission_tasks').get()).toEqual({ n: 2 })
    expect(db.prepare("SELECT count(*) AS n FROM activities WHERE type='task_created'").get()).toEqual({ n: 2 })
  })

  it('rolls back task creation and project ticket allocation when membership insertion fails', () => {
    const draft = save()
    const approved = writeMission(db, 1, 'reviewer', {
      action: 'approve', id: draft.id, version: draft.version, revision: draft.revision,
    })
    db.exec(`CREATE TRIGGER reject_mission_link BEFORE INSERT ON mission_tasks
      BEGIN SELECT RAISE(ABORT, 'synthetic link failure'); END`)

    expect(() => writeMission(db, 1, 'operator-one', {
      action: 'start', id: approved.id, version: approved.version, revision: approved.revision,
    })).toThrow(/synthetic link failure/)
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT ticket_counter FROM projects WHERE id=?').get(project.id)).toEqual({ ticket_counter: 0 })
    expect(readMissions(db, 1, draft.id)[0].status).toBe('approved')
    expect(db.prepare('SELECT COUNT(*) AS count FROM mission_events WHERE mission_id=?').get(draft.id)).toEqual({ count: 2 })
  })

  it('rejects replayed create request IDs without making a second mission', () => {
    save()
    expect(() => save()).toThrow(MissionConflict)
    expect(db.prepare('SELECT COUNT(*) AS count FROM missions').get()).toEqual({ count: 1 })
  })
})

it('retains existing tasks and requires reapproval when replacing a deleted project', () => {
  let current = save()
  const ref = () => ({ id: current.id, version: current.version, revision: current.revision })
  const act = (action: 'approve' | 'start' | 'pause' | 'advance') => {
    current = writeMission(db, 1, 'operator-one', { ...ref(), action })
  }
  act('approve')
  act('start')
  const first = current.tasks[0].task_id
  db.prepare('DELETE FROM projects WHERE id=?').run(project.id)
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(first)
  act('pause')
  const replacement = db.prepare("INSERT INTO projects(workspace_id,name,slug,ticket_prefix) VALUES (1,'New','new','NEW') RETURNING id,name").get() as typeof project
  const plan = { ...current.plan, project: replacement }
  expect(() => writeMission(db, 1, 'operator-one', { ...ref(), action: 'edit', plan: { ...plan, goal: 'Different' } })).toThrow(MissionConflict)
  current = writeMission(db, 1, 'operator-one', { ...ref(), action: 'edit', plan })
  expect(current.status).toBe('draft')
  expect(() => act('start')).toThrow(MissionConflict)
  act('approve')
  act('start')
  expect(current.tasks.map(t => t.task_id)).toEqual([first])
  act('advance')
  expect(db.prepare('SELECT project_id FROM tasks WHERE id=?').get(current.tasks[1].task_id)).toEqual({ project_id: replacement.id })
})
