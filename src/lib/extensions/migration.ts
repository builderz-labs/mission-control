import type { Migration } from '../migrations'

export const extensionMigration: Migration = {
  id: '064_extensions',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS extension_pins (
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        extension_id TEXT NOT NULL,
        publisher TEXT NOT NULL,
        digest TEXT NOT NULL,
        previous_digest TEXT,
        grant_name TEXT,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        revision INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, extension_id)
      );
      CREATE TABLE IF NOT EXISTS extension_audit (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        actor_id INTEGER NOT NULL,
        extension_id TEXT NOT NULL,
        action TEXT NOT NULL,
        digest TEXT,
        capability TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS extension_audit_workspace ON extension_audit(workspace_id, id);
    `)
  },
}
