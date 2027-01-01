import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ home: '', db: null as Database.Database | null }))
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => state.home }))
vi.mock('../db', () => ({ getDatabase: () => state.db, logAuditEvent: vi.fn() }))
vi.mock('../workspace-isolation', () => ({ resolveSharedRuntimeWorkspaceId: () => 1 }))
vi.mock('../logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
import { syncLocalAgents } from '../local-agent-sync'

it('preserves a UI route across identity refresh but honors a subsequent explicit disk change', async () => {
  state.home = mkdtempSync(join(tmpdir(), 'mc-provider-sync-'))
  const db = state.db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, role TEXT, soul_content TEXT, status TEXT,
      source TEXT, content_hash TEXT, workspace_path TEXT, config TEXT, created_at INTEGER, updated_at INTEGER, workspace_id INTEGER)`)
    const dir = join(state.home, '.agents', 'test')
    mkdirSync(dir, { recursive: true })
    const config = join(dir, 'config.json')
    writeFileSync(config, '{"dispatchModel":"sonnet","dispatchMaxBudgetUsd":5}')
    const read = () => JSON.parse((db.prepare('SELECT config FROM agents WHERE workspace_id = 1').get() as { config: string }).config)
    expect((await syncLocalAgents(1)).ok).toBe(true)
    db.prepare("UPDATE agents SET config = json_remove(config, '$._dispatchDisk')").run()
    expect((await syncLocalAgents(1)).ok).toBe(true)
    expect(read()._dispatchDisk.dispatchModel).toBeTruthy()
    db.prepare("UPDATE agents SET config = json_set(config, '$.dispatchModel', 'openai/gpt-4.1')").run()
    writeFileSync(join(dir, 'soul.md'), 'Updated identity')
    expect((await syncLocalAgents(1)).ok).toBe(true)
    expect(read().dispatchModel).toBe('openai/gpt-4.1')
    // An upgrade where the very first refresh sees a new disk setting.
    db.prepare("UPDATE agents SET config = json_remove(config, '$._dispatchDisk')").run()
    writeFileSync(config, '{"dispatchModel":"manual","dispatchMaxBudgetUsd":1}')
    expect((await syncLocalAgents(1)).ok).toBe(true)
    expect(read()).toMatchObject({ dispatchModel: 'manual', dispatchMaxBudgetUsd: 1 })
    db.prepare("UPDATE agents SET config = json_set(config, '$.dispatchEffort', 'high')").run()
    writeFileSync(config, '{}')
    expect((await syncLocalAgents(1)).ok).toBe(true)
    expect(read().dispatchModel).toBeUndefined()
    expect(read().dispatchMaxBudgetUsd).toBeUndefined()
    expect(read().dispatchEffort).toBe('high')
  } finally { db.close(); rmSync(state.home, { recursive: true, force: true }) }
})

it('handles a first-sync disk deletion and an ambiguous Markdown identity edit on upgrade', async () => {
  state.home = mkdtempSync(join(tmpdir(), 'mc-provider-upgrade-'))
  const db = state.db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, role TEXT, soul_content TEXT, status TEXT,
      source TEXT, content_hash TEXT, workspace_path TEXT, config TEXT, created_at INTEGER, updated_at INTEGER, workspace_id INTEGER)`)
    const dir = join(state.home, '.agents', 'test')
    mkdirSync(dir, { recursive: true })
    const config = join(dir, 'config.json')
    const flat = join(state.home, '.agents', 'flat.md')
    writeFileSync(config, '{"dispatchModel":"sonnet"}')
    writeFileSync(flat, '---\nmodel: sonnet\n---\nFirst')
    expect((await syncLocalAgents(1)).ok).toBe(true)
    db.exec(`UPDATE agents SET config = json_remove(config, '$._dispatchDisk');
      UPDATE agents SET config = json_set(config, '$.model', 'opus') WHERE name = 'flat'`)
    writeFileSync(config, '{}')
    writeFileSync(flat, '---\nmodel: sonnet\n---\nUpdated')
    expect((await syncLocalAgents(1)).ok).toBe(true)
    const read = (name: string) => JSON.parse((db.prepare('SELECT config FROM agents WHERE name = ?').get(name) as { config: string }).config)
    expect(read('test').dispatchModel).toBeUndefined()
    expect(read('flat')).toMatchObject({ model: 'opus', _dispatchConflict: true })
  } finally { db.close(); rmSync(state.home, { recursive: true, force: true }) }
})
