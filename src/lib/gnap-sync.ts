/**
 * GNAP Sync Engine — push MC tasks to a Git-Native Agent Protocol repo.
 *
 * SQLite remains the primary store. The GNAP repo is an optional sync target
 * following the same pattern as `github-sync-engine.ts`.
 *
 * Phase 1: MC → GNAP only (push). Pull/bidirectional sync is Phase 2.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { logger } from '@/lib/logger'

// ── Status / priority mapping ──────────────────────────────────

const MC_TO_GNAP_STATUS: Record<string, string> = {
  backlog: 'backlog',
  pending: 'backlog',
  inbox: 'backlog',
  assigned: 'ready',
  ready: 'ready',
  in_progress: 'in_progress',
  review: 'review',
  quality_review: 'review',
  completed: 'done',
  done: 'done',
  awaiting_owner: 'blocked',
  failed: 'blocked',
  blocked: 'blocked',
  cancelled: 'cancelled',
}

const GNAP_TO_MC_STATUS: Record<string, string> = {
  backlog: 'backlog',
  ready: 'assigned',
  in_progress: 'in_progress',
  review: 'review',
  done: 'done',
  blocked: 'blocked',
  cancelled: 'cancelled',
}

const MC_TO_GNAP_PRIORITY: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  critical: 'critical',
  urgent: 'critical',
}

export function mcStatusToGnap(status: string): string {
  return MC_TO_GNAP_STATUS[status] || 'backlog'
}

export function gnapStatusToMc(state: string): string {
  return GNAP_TO_MC_STATUS[state] || 'inbox'
}

export function mcPriorityToGnap(priority: string): string {
  return MC_TO_GNAP_PRIORITY[priority] || 'medium'
}

// ── GNAP task JSON type ────────────────────────────────────────

export interface GnapTask {
  id: string
  title: string
  description: string
  state: string
  assignee: string
  priority: string
  tags: string[]
  created: string
  updated: string
  mc_id: number
  mc_project_id: number | null
}

// ── Git helpers ────────────────────────────────────────────────

// Fallback author for GNAP commits when git has no identity configured (fresh
// Docker container, CI runner). Without it `git commit` aborts with "Author
// identity unknown" and GNAP init/sync fails. A configured user.name/user.email
// or GIT_AUTHOR_*/GIT_COMMITTER_* env vars always take precedence.
const FALLBACK_GIT_NAME = 'Mission Control'
const FALLBACK_GIT_EMAIL = 'mission-control@localhost'

function hasGitConfig(repoPath: string, key: string): boolean {
  try {
    execFileSync('git', ['config', '--get', key], {
      cwd: repoPath,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}

function commitIdentityEnv(repoPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (!env.GIT_AUTHOR_NAME && !env.GIT_COMMITTER_NAME && !hasGitConfig(repoPath, 'user.name')) {
    env.GIT_AUTHOR_NAME = FALLBACK_GIT_NAME
    env.GIT_COMMITTER_NAME = FALLBACK_GIT_NAME
  }
  if (!env.GIT_AUTHOR_EMAIL && !env.GIT_COMMITTER_EMAIL && !hasGitConfig(repoPath, 'user.email')) {
    env.GIT_AUTHOR_EMAIL = FALLBACK_GIT_EMAIL
    env.GIT_COMMITTER_EMAIL = FALLBACK_GIT_EMAIL
  }
  return env
}

function git(repoPath: string, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: 15_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(args[0] === 'commit' ? { env: commitIdentityEnv(repoPath) } : {}),
    }).trim()
  } catch (err: any) {
    const stderr = err.stderr?.toString?.() || ''
    throw new Error(`git ${args[0]} failed: ${stderr || err.message}`)
  }
}

function hasRemote(repoPath: string): boolean {
  try {
    const remotes = git(repoPath, ['remote'])
    return remotes.length > 0
  } catch {
    return false
  }
}

function hasChanges(repoPath: string): boolean {
  try {
    const status = git(repoPath, ['status', '--porcelain'])
    return status.length > 0
  } catch {
    return false
  }
}

// ── Core functions ─────────────────────────────────────────────

export function initGnapRepo(repoPath: string): void {
  fs.mkdirSync(path.join(repoPath, 'tasks'), { recursive: true })

  const versionFile = path.join(repoPath, 'version')
  try {
    fs.writeFileSync(versionFile, '1\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }

  const agentsFile = path.join(repoPath, 'agents.json')
  try {
    fs.writeFileSync(agentsFile, JSON.stringify({ agents: [] }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }

  // Init git if not already a repo
  const gitDir = path.join(repoPath, '.git')
  if (!fs.existsSync(gitDir)) {
    git(repoPath, ['init'])
    git(repoPath, ['add', '.'])
    git(repoPath, ['commit', '-m', 'Initialize GNAP repository'])
  }

  logger.info({ repoPath }, 'GNAP repo initialized')
}

export interface McTask {
  id: number
  title: string
  description?: string | null
  status: string
  priority: string
  assigned_to?: string | null
  tags?: string[] | string | null
  created_at?: number | null
  updated_at?: number | null
  project_id?: number | null
}

function taskToGnapJson(task: McTask): GnapTask {
  const tags = Array.isArray(task.tags)
    ? task.tags
    : (typeof task.tags === 'string' ? JSON.parse(task.tags || '[]') : [])

  return {
    id: `mc-${task.id}`,
    title: task.title,
    description: task.description || '',
    state: mcStatusToGnap(task.status),
    assignee: task.assigned_to || '',
    priority: mcPriorityToGnap(task.priority),
    tags,
    created: task.created_at
      ? new Date(task.created_at * 1000).toISOString()
      : new Date().toISOString(),
    updated: task.updated_at
      ? new Date(task.updated_at * 1000).toISOString()
      : new Date().toISOString(),
    mc_id: task.id,
    mc_project_id: task.project_id ?? null,
  }
}

export function pushTaskToGnap(task: McTask, repoPath: string): void {
  const tasksDir = path.join(repoPath, 'tasks')
  fs.mkdirSync(tasksDir, { recursive: true })

  const gnapTask = taskToGnapJson(task)
  const filePath = path.join(tasksDir, `${gnapTask.id}.json`)
  fs.writeFileSync(filePath, JSON.stringify(gnapTask, null, 2) + '\n')

  git(repoPath, ['add', path.relative(repoPath, filePath)])

  if (hasChanges(repoPath)) {
    git(repoPath, ['commit', '-m', `Update task ${gnapTask.id}: ${task.title}`])
  }

  if (hasRemote(repoPath)) {
    try {
      git(repoPath, ['push'])
    } catch (err) {
      logger.warn({ err, repoPath }, 'GNAP push to remote failed (continuing)')
    }
  }
}

export function removeTaskFromGnap(taskId: number, repoPath: string): void {
  const filePath = path.join(repoPath, 'tasks', `mc-${taskId}.json`)

  if (!fs.existsSync(filePath)) return

  git(repoPath, ['rm', path.relative(repoPath, filePath)])

  if (hasChanges(repoPath)) {
    git(repoPath, ['commit', '-m', `Remove task mc-${taskId}`])
  }

  if (hasRemote(repoPath)) {
    try {
      git(repoPath, ['push'])
    } catch (err) {
      logger.warn({ err, repoPath }, 'GNAP push to remote failed (continuing)')
    }
  }
}

export function pullTasksFromGnap(repoPath: string): GnapTask[] {
  const tasksDir = path.join(repoPath, 'tasks')
  if (!fs.existsSync(tasksDir)) return []

  // Pull remote changes first if available
  if (hasRemote(repoPath)) {
    try {
      git(repoPath, ['pull', '--rebase'])
    } catch (err) {
      logger.warn({ err, repoPath }, 'GNAP pull from remote failed (using local)')
    }
  }

  const files = fs.readdirSync(tasksDir).filter(f => f.endsWith('.json'))
  const tasks: GnapTask[] = []

  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(tasksDir, file), 'utf-8')
      tasks.push(JSON.parse(content))
    } catch (err) {
      logger.warn({ err, file }, 'Failed to parse GNAP task file')
    }
  }

  return tasks
}

export interface SyncResult {
  pushed: number
  pulled: number
  errors: string[]
  lastSync: string
}

export function syncGnap(repoPath: string): SyncResult {
  const result: SyncResult = {
    pushed: 0,
    pulled: 0,
    errors: [],
    lastSync: new Date().toISOString(),
  }

  // Pull remote if available
  if (hasRemote(repoPath)) {
    try {
      git(repoPath, ['pull', '--rebase'])
    } catch (err: any) {
      result.errors.push(`Pull failed: ${err.message}`)
    }
  }

  // Count local tasks
  const tasksDir = path.join(repoPath, 'tasks')
  if (fs.existsSync(tasksDir)) {
    result.pushed = fs.readdirSync(tasksDir).filter(f => f.endsWith('.json')).length
  }

  // Push if remote available
  if (hasRemote(repoPath) && hasChanges(repoPath)) {
    try {
      git(repoPath, ['add', '.'])
      git(repoPath, ['commit', '-m', `Sync from Mission Control at ${result.lastSync}`])
      git(repoPath, ['push'])
    } catch (err: any) {
      result.errors.push(`Push failed: ${err.message}`)
    }
  }

  return result
}

export function getGnapStatus(repoPath: string): {
  initialized: boolean
  taskCount: number
  hasRemote: boolean
  remoteUrl: string
} {
  const tasksDir = path.join(repoPath, 'tasks')
  const initialized = fs.existsSync(path.join(repoPath, 'version'))
  const taskCount = initialized && fs.existsSync(tasksDir)
    ? fs.readdirSync(tasksDir).filter(f => f.endsWith('.json')).length
    : 0

  let remote = false
  let remoteUrl = ''
  if (initialized) {
    try {
      remote = hasRemote(repoPath)
      if (remote) {
        remoteUrl = git(repoPath, ['remote', 'get-url', 'origin'])
      }
    } catch { /* no remote */ }
  }

  return { initialized, taskCount, hasRemote: remote, remoteUrl }
}
