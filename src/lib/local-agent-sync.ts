/**
 * Local Agent Sync — Discovers agent definitions from local directories
 * and syncs them bidirectionally with the MC database.
 *
 * Scans:
 *   ~/.agents/         — top-level dirs with agent config files
 *   ~/.codex/agents/   — Codex agent definitions
 *   ~/.claude/agents/  — Claude agent definitions (if present)
 *
 * A directory counts as an agent if it contains one of:
 *   AGENT.md, agent.md, soul.md, identity.md, config.json, agent.json
 */

import { preserveDispatchSettings } from './dispatch-route'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { getDatabase, logAuditEvent } from './db'
import { logger } from './logger'
import { resolveSharedRuntimeWorkspaceId } from './workspace-isolation'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface DiskAgent {
  name: string
  dir: string
  role: string
  soulContent: string | null
  configContent: string | null
  contentHash: string
}

interface AgentRow {
  id: number
  name: string
  role: string
  soul_content: string | null
  status: string
  source: string | null
  content_hash: string | null
  workspace_path: string | null
  config: string | null
}

// Detection files — order matters: first found wins for role extraction
const IDENTITY_FILES = ['soul.md', 'AGENT.md', 'agent.md', 'identity.md', 'SKILL.md']
const CONFIG_FILES = ['config.json', 'agent.json']
const ALL_MARKERS = [...IDENTITY_FILES, ...CONFIG_FILES]

// YAML frontmatter fields for flat .md agent files (Claude Code format)
interface AgentFrontmatter {
  name?: string
  description?: string
  model?: string
  color?: string
  tools?: string[]
}

function parseYamlFrontmatter(content: string): { frontmatter: AgentFrontmatter; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!match) return { frontmatter: {}, body: content }
  const raw = match[1]
  const body = match[2]
  const fm: AgentFrontmatter = {}
  for (const line of raw.split('\n')) {
    const kv = line.match(/^(\w+)\s*:\s*(.+)$/)
    if (!kv) continue
    const [, key, val] = kv
    const cleaned = val.replace(/^["']|["']$/g, '').trim()
    if (key === 'name') fm.name = cleaned
    else if (key === 'description') fm.description = cleaned
    else if (key === 'model') fm.model = cleaned
    else if (key === 'color') fm.color = cleaned
    else if (key === 'tools') {
      try { fm.tools = JSON.parse(val) } catch { /* ignore */ }
    }
  }
  return { frontmatter: fm, body }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function readRegularFile(path: string): string | null {
  let descriptor: number
  try {
    descriptor = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    if (!fstatSync(descriptor).isFile()) return null
    return readFileSync(descriptor, 'utf8')
  } finally {
    closeSync(descriptor)
  }
}

function extractRole(content: string): string {
  const lines = content.split('\n').map(l => l.trim()).filter(Boolean)
  // Look for "role:" or "theme:" in first 10 lines
  for (const line of lines.slice(0, 10)) {
    const match = line.match(/^(?:role|theme)\s*:\s*(.+)$/i)
    if (match?.[1]) return match[1].trim()
  }
  return 'agent'
}

function getLocalAgentRoots(): string[] {
  const home = homedir()
  return [
    join(home, '.agents'),
    join(home, '.codex', 'agents'),
    join(home, '.claude', 'agents'),
    join(home, '.hermes', 'skills'),
  ]
}

// ---------------------------------------------------------------------------
// Disk scanner
// ---------------------------------------------------------------------------

function scanLocalAgents(): DiskAgent[] {
  const agents: DiskAgent[] = []
  const seen = new Set<string>()

  for (const root of getLocalAgentRoots()) {
    if (!existsSync(root)) continue
    let entries: string[]
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }

    for (const entry of entries) {
      // Skip 'skills' subdirectory — that's the skill roots
      if (entry === 'skills') continue

      const fullPath = join(root, entry)
      let stat
      try {
        stat = statSync(fullPath)
      } catch {
        continue
      }

      // --- Flat .md agent files (Claude Code format) ---
      if (stat.isFile() && entry.endsWith('.md') && entry !== 'CLAUDE.md' && entry !== 'AGENTS.md') {
        try {
          const content = readRegularFile(fullPath)
          if (content === null) continue
          const { frontmatter, body } = parseYamlFrontmatter(content)
          const agentName = frontmatter.name || entry.replace(/\.md$/, '')
          if (seen.has(agentName)) continue
          seen.add(agentName)

          const configObj: Record<string, unknown> = {}
          if (frontmatter.model) configObj.model = frontmatter.model
          if (frontmatter.color) configObj.color = frontmatter.color
          if (frontmatter.tools) configObj.tools = frontmatter.tools
          if (frontmatter.description) configObj.description = frontmatter.description
          const configJson = Object.keys(configObj).length > 0 ? JSON.stringify(configObj) : null

          agents.push({
            name: agentName,
            dir: fullPath,
            role: frontmatter.description ? 'agent' : 'agent',
            soulContent: body.trim() || null,
            configContent: configJson,
            contentHash: sha256(content),
          })
        } catch { /* unreadable */ }
        continue
      }

      // --- Directory-based agents (workspace format) ---
      if (!stat.isDirectory()) continue

      // Check if any marker file exists
      const hasMarker = ALL_MARKERS.some(f => existsSync(join(fullPath, f)))
      if (!hasMarker) continue

      if (seen.has(entry)) continue
      seen.add(entry)

      // Read identity content (soul/agent/identity.md)
      let soulContent: string | null = null
      let role = 'agent'
      for (const f of IDENTITY_FILES) {
        const p = join(fullPath, f)
        if (existsSync(p)) {
          try {
            soulContent = readFileSync(p, 'utf8')
            role = extractRole(soulContent)
            break
          } catch { /* unreadable */ }
        }
      }

      // Read config JSON if present
      let configContent: string | null = null
      for (const f of CONFIG_FILES) {
        const p = join(fullPath, f)
        if (existsSync(p)) {
          try {
            configContent = readFileSync(p, 'utf8')
            break
          } catch { /* unreadable */ }
        }
      }

      // Build content hash from whatever identity files exist
      const hashInput = (soulContent || '') + (configContent || '')
      if (!hashInput) continue

      agents.push({
        name: entry,
        dir: fullPath,
        role,
        soulContent,
        configContent,
        contentHash: sha256(hashInput),
      })
    }
  }

  return agents
}

// ---------------------------------------------------------------------------
// Sync engine
// ---------------------------------------------------------------------------

// Record only fingerprints of disk-owned route fields so a later unrelated
// identity edit cannot silently undo a more recent operator selection.
function mergeLocalSettings(imported: string | null, saved: string | null, legacy: 'unchanged' | 'disk' | 'ambiguous' = 'unchanged'): string | null {
  const merged = preserveDispatchSettings(imported, saved)
  let disk, previous, next
  try {
    disk = JSON.parse(imported || '{}')
    previous = JSON.parse(saved || '{}')
    next = JSON.parse(merged || '{}')
  } catch { return merged }
  if (![disk, previous, next].every(v => v && typeof v === 'object' && !Array.isArray(v))) return merged
  const fingerprints: Record<string, string> = {}
  let conflict = previous._dispatchConflict === true
  for (const field of ['model', 'dispatchRuntime', 'dispatchModel', 'dispatchEffort', 'dispatchAllowedTools', 'dispatchMaxBudgetUsd', 'dispatchCwd']) {
    const hash = sha256(JSON.stringify(disk[field] ?? null))
    fingerprints[field] = hash
    const baseline = previous._dispatchDisk?.[field]
    // Before field fingerprints existed, the previous content hash still
    // distinguishes an identity-only refresh from a changed config file.
    const savedField = Object.hasOwn(previous, field)
    if (!baseline && legacy === 'ambiguous' && savedField && sha256(JSON.stringify(previous[field])) !== hash) {
      // Flat Markdown hashes include formatting. Never infer ownership from
      // a changed body, or resume automatic sends until an operator reviews.
      conflict = true
      if (field === 'model' || !Object.hasOwn(disk, field)) next[field] = previous[field]
    } else if (((!baseline && legacy === 'unchanged') || baseline === hash) && savedField) {
      next[field] = previous[field]
    } else if ((baseline ? baseline !== hash : legacy === 'disk') && !Object.hasOwn(disk, field)) {
      delete next[field]
    }
  }
  if (conflict) next._dispatchConflict = true
  return JSON.stringify({ ...next, _dispatchDisk: fingerprints })
}

export async function syncLocalAgents(requestedWorkspaceId?: number): Promise<{ ok: boolean; message: string }> {
  const workspaceId = resolveSharedRuntimeWorkspaceId(requestedWorkspaceId)
  if (workspaceId === null) {
    return { ok: false, message: 'Local agent sync requires one unambiguous shared workspace' }
  }

  try {
    const db = getDatabase()
    const diskAgents = scanLocalAgents()
    const now = Math.floor(Date.now() / 1000)

    const diskMap = new Map<string, DiskAgent>()
    for (const a of diskAgents) {
      diskMap.set(a.name, a)
    }

    // Fetch DB agents with source='local'
    const dbRows = db.prepare(
      `SELECT id, name, role, soul_content, status, source, content_hash, workspace_path, config FROM agents WHERE source = 'local' AND workspace_id = ?`
    ).all(workspaceId) as AgentRow[]

    const dbMap = new Map<string, AgentRow>()
    for (const r of dbRows) {
      dbMap.set(r.name, r)
    }

    let created = 0
    let updated = 0
    let removed = 0

    const insertStmt = db.prepare(`
      INSERT INTO agents (name, role, soul_content, status, source, content_hash, workspace_path, config, created_at, updated_at, workspace_id)
      VALUES (?, ?, ?, 'offline', 'local', ?, ?, ?, ?, ?, ?)
    `)
    const updateStmt = db.prepare(`
      UPDATE agents SET role = ?, soul_content = ?, content_hash = ?, workspace_path = ?, config = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?
    `)
    const markRemovedStmt = db.prepare(`
      UPDATE agents SET status = 'offline', updated_at = ? WHERE id = ? AND workspace_id = ?
    `)

    db.transaction(() => {
      // Disk → DB: additions and changes
      for (const [name, disk] of diskMap) {
        const existing = dbMap.get(name)
        const configJson = disk.configContent ? disk.configContent : null

        if (!existing) {
          insertStmt.run(name, disk.role, disk.soulContent, disk.contentHash, disk.dir, mergeLocalSettings(configJson, null), now, now, workspaceId)
          created++
        } else if (existing.content_hash !== disk.contentHash) {
          const oldSoul = existing.soul_content || ''
          const legacy = existing.content_hash === sha256(oldSoul + (configJson || '')) ? 'unchanged'
            : existing.content_hash === sha256(oldSoul + (existing.config || '')) ? 'disk' : 'ambiguous'
          const merged = mergeLocalSettings(configJson, existing.config, legacy)
          updateStmt.run(disk.role, disk.soulContent, disk.contentHash, disk.dir, merged, now, existing.id, workspaceId)
          updated++
        } else if (!existing.config?.includes('"_dispatchDisk"')) {
          // Baseline unchanged pre-upgrade records without rewriting their
          // unrelated saved preferences or counting them as identity edits.
          const merged = mergeLocalSettings(configJson, existing.config)
          if (merged?.includes('"_dispatchDisk"')) {
            db.prepare(`UPDATE agents SET config = json_set(coalesce(config, '{}'), '$._dispatchDisk',
              json_extract(?, '$._dispatchDisk')) WHERE id = ? AND workspace_id = ? AND config IS ?`)
              .run(merged, existing.id, workspaceId, existing.config)
          }
        }
      }

      // Agents that vanished from disk — mark offline but don't delete
      for (const [name, row] of dbMap) {
        if (!diskMap.has(name) && row.status !== 'offline') {
          markRemovedStmt.run(now, row.id, workspaceId)
          removed++
        }
      }
    })()

    const msg = `Local agent sync: ${created} added, ${updated} updated, ${removed} marked offline (${diskAgents.length} on disk)`
    if (created > 0 || updated > 0 || removed > 0) {
      logger.info(msg)
      logAuditEvent({
        action: 'local_agent_sync',
        actor: 'scheduler',
        detail: { created, updated, removed, total: diskAgents.length },
        workspace_id: workspaceId,
      })
    }
    return { ok: true, message: msg }
  } catch (err: any) {
    logger.error({ err }, 'Local agent sync failed')
    return { ok: false, message: `Local agent sync failed: ${err.message}` }
  }
}

/**
 * Write agent soul content back to disk (UI → Disk direction).
 * Called when a user edits a local agent's soul in the MC UI.
 */
export function writeLocalAgentSoul(agentDir: string, soulContent: string): void {
  // Prefer soul.md, fall back to AGENT.md
  const soulPath = join(agentDir, 'soul.md')
  const agentMdPath = join(agentDir, 'AGENT.md')

  mkdirSync(agentDir, { recursive: true })
  const writeFlags = constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW || 0)
  const createFlags = writeFlags | constants.O_CREAT | constants.O_EXCL
  let descriptor: number
  try {
    descriptor = openSync(soulPath, writeFlags)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    try {
      descriptor = openSync(agentMdPath, writeFlags)
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code !== 'ENOENT') throw fallbackError
      descriptor = openSync(soulPath, createFlags, 0o600)
    }
  }
  try {
    writeFileSync(descriptor, soulContent, 'utf8')
  } finally {
    closeSync(descriptor)
  }

  // Update the DB hash so the next sync doesn't re-overwrite
  try {
    const db = getDatabase()
    const hash = sha256(soulContent)
    db.prepare(`UPDATE agents SET content_hash = ?, updated_at = ? WHERE workspace_path = ? AND source = 'local'`)
      .run(hash, Math.floor(Date.now() / 1000), agentDir)
  } catch { /* best-effort */ }
}
