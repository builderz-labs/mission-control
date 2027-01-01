import type { Migration } from '../migrations'

export const missionMigration: Migration = {
  id: '061_missions',
  up(db) {
    db.exec(`
      CREATE TABLE missions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        plan TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','active','paused')),
        approved_by TEXT,
        approved_at INTEGER,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
        UNIQUE(workspace_id, request_id),
        UNIQUE(workspace_id, id)
      );
      CREATE INDEX missions_recent ON missions(workspace_id, updated_at DESC, id DESC);
      CREATE TABLE mission_tasks (
        workspace_id INTEGER NOT NULL,
        mission_id INTEGER NOT NULL,
        step_index INTEGER NOT NULL,
        task_id INTEGER NOT NULL UNIQUE,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        superseded_at INTEGER,
        FOREIGN KEY(workspace_id, mission_id) REFERENCES missions(workspace_id, id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX current_mission_task ON mission_tasks(workspace_id, mission_id, step_index)
        WHERE superseded_at IS NULL;
      CREATE TABLE mission_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        mission_id INTEGER NOT NULL,
        version INTEGER NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        plan_snapshot TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        FOREIGN KEY(workspace_id, mission_id) REFERENCES missions(workspace_id, id) ON DELETE CASCADE
      );
      CREATE INDEX mission_history ON mission_events(workspace_id, mission_id, id);
    `)
  },
}
