import { existsSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import { config } from '@/lib/config'
import { resolveWithin } from '@/lib/paths'

function resolvePath(candidate: string): string {
  if (isAbsolute(candidate)) return resolve(candidate)
  if (!config.openclawStateDir) throw new Error('OPENCLAW_STATE_DIR not configured')
  return resolveWithin(config.openclawStateDir, candidate)
}

export function getAgentWorkspaceCandidates(
  agentConfig: any,
  agentName: string,
  workspacePath?: string | null,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (value?: string | null) => {
    if (!value) return
    try {
      const resolved = resolvePath(value)
      if (seen.has(resolved)) return
      seen.add(resolved)
      out.push(resolved)
    } catch {
      // ignore invalid/out-of-bounds candidates
    }
  }

  const rawWorkspace = typeof agentConfig?.workspace === 'string' ? agentConfig.workspace.trim() : ''
  const openclawIdRaw =
    typeof agentConfig?.openclawId === 'string' && agentConfig.openclawId.trim()
      ? agentConfig.openclawId.trim()
      : agentName
  const openclawId = openclawIdRaw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')

  push(rawWorkspace || null)
  // Set by local agent sync (agents.workspace_path) for agents found on disk.
  push(typeof workspacePath === 'string' && workspacePath.trim() ? workspacePath.trim() : null)
  push(`workspace-${openclawId}`)
  push(`agents/${openclawId}`)
  push('workspace')

  return out.filter((value) => existsSync(value))
}

export function readAgentWorkspaceFile(
  workspaceCandidates: string[],
  names: string[]
): { content: string; path: string; exists: true } | { content: ''; path: null; exists: false } {
  const { readFileSync } = require('node:fs') as typeof import('node:fs')
  for (const workspace of workspaceCandidates) {
    for (const name of names) {
      try {
        const fullPath = resolveWithin(workspace, name)
        if (existsSync(fullPath)) {
          return { content: readFileSync(fullPath, 'utf-8'), path: fullPath, exists: true }
        }
      } catch {
        // ignore and continue
      }
    }
  }
  return { content: '', path: null, exists: false }
}

/**
 * Write-time guard for caller-supplied agent workspace locations.
 * Admins may point an agent at any directory. Other roles (operator) may only
 * use locations inside OPENCLAW_STATE_DIR, so an agent config can never be used
 * to make the dashboard read or write arbitrary host paths.
 * Returns an error message, or null when the value is acceptable.
 */
export function checkWorkspaceOverride(role: string | undefined, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') return 'workspace must be a string'
  if (value.includes('\0')) return 'workspace contains invalid characters'
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (role === 'admin') return null
  const root = config.openclawStateDir
  if (!root) return 'workspace overrides require an admin when OPENCLAW_STATE_DIR is not configured'
  try {
    const target = isAbsolute(trimmed) ? resolve(trimmed) : resolveWithin(root, trimmed)
    const resolvedRoot = resolve(root)
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) {
      return 'workspace must be inside OPENCLAW_STATE_DIR unless you are an admin'
    }
  } catch {
    return 'workspace must be inside OPENCLAW_STATE_DIR unless you are an admin'
  }
  return null
}

/** Checks `workspace` on an agent config object (see checkWorkspaceOverride). */
export function checkAgentConfigWorkspace(role: string | undefined, agentConfig: unknown): string | null {
  if (!agentConfig || typeof agentConfig !== 'object') return null
  return checkWorkspaceOverride(role, (agentConfig as Record<string, unknown>).workspace)
}
