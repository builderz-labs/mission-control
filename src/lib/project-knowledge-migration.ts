import type { Migration } from './migrations'

export const projectKnowledgeMigration: Migration = {
  id: '062_project_knowledge',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_knowledge_versions (
        workspace_id INTEGER NOT NULL,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version > 0),
        kind TEXT NOT NULL CHECK (kind IN ('decision','guidance')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source TEXT,
        author TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        reviewed_by TEXT,
        reviewed_at INTEGER,
        PRIMARY KEY (workspace_id, project_id, id, version)
      )
    `)
  },
}
