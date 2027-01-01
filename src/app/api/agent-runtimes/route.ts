import { existsSync } from 'node:fs'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'
import { detectAllRuntimes, detectRuntime, getRuntimeCapabilities, startInstall, getInstallJob, getActiveJobs, generateDockerSidecar } from '@/lib/agent-runtimes'
import type { RuntimeId, DeploymentMode } from '@/lib/agent-runtimes'
import { runtimeInstallsEnabled } from '@/lib/runtime-install-security'
import { clearHermesDetectionCache } from '@/lib/hermes-sessions'
import { logAuditEvent } from '@/lib/db'
import { runtimeEvidence } from '@/lib/runtime-evidence'
import { logger } from '@/lib/logger'

const VALID_RUNTIMES = new Set<RuntimeId>(['openclaw', 'hermes', 'claude', 'codex', 'opencode'])
const VALID_MODES = new Set<DeploymentMode>(['local', 'docker'])

export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDeny = denyUnscopedResourceForStrictWorkspace(auth.user, 'host_administration', new URL(request.url).pathname)
  if (isolationDeny) return isolationDeny

  // Clear caches so freshly-installed runtimes are detected immediately
  clearHermesDetectionCache()
  // Capability manifests are declared per adapter version (#900) — composed
  // here so detection (host state) and capability depth (adapter code) stay
  // separate truths.
  const runtimes = detectAllRuntimes().map((runtime) => ({
    ...runtime,
    evidence: runtimeEvidence(runtime),
    capabilities: getRuntimeCapabilities(runtime.id),
  }))
  const activeJobs = getActiveJobs()
  const isDocker = existsSync('/.dockerenv')

  return NextResponse.json({ runtimes, activeJobs, isDocker, runtimeInstallsEnabled: runtimeInstallsEnabled() })
}

export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'admin')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDeny = denyUnscopedResourceForStrictWorkspace(auth.user, 'host_administration', new URL(request.url).pathname)
  if (isolationDeny) return isolationDeny

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { action } = body

  if (action === 'install') {
    const runtime = body.runtime as RuntimeId
    const mode = (body.mode || 'local') as DeploymentMode
    if (!runtime || !VALID_RUNTIMES.has(runtime)) {
      return NextResponse.json({ error: 'Invalid runtime. Use: openclaw, hermes, claude, codex, opencode' }, { status: 400 })
    }
    if (!VALID_MODES.has(mode)) {
      return NextResponse.json({ error: 'Invalid mode. Use: local, docker' }, { status: 400 })
    }
    if (mode === 'local' && !runtimeInstallsEnabled()) {
      return NextResponse.json({
        error: 'Local runtime installs are disabled. Set MC_ENABLE_RUNTIME_INSTALLS=1 after reviewing the supply-chain requirements.',
      }, { status: 403 })
    }

    logger.info({ runtime, mode, actor: auth.user.username }, 'Starting agent runtime install')
    logAuditEvent({
      action: 'agent_runtime.install',
      actor: auth.user.username,
      detail: JSON.stringify({ runtime, mode }),
      workspace_id: auth.user.workspace_id ?? 1,
    })

    const job = startInstall(runtime, mode)
    return NextResponse.json({ jobId: job.id, job })
  }

  if (action === 'job-status') {
    const { jobId } = body
    if (!jobId) return NextResponse.json({ error: 'jobId required' }, { status: 400 })
    const job = getInstallJob(jobId)
    if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 })
    return NextResponse.json({ job })
  }

  if (action === 'docker-compose') {
    const runtime = body.runtime as RuntimeId
    if (!runtime || !VALID_RUNTIMES.has(runtime)) {
      return NextResponse.json({ error: 'Invalid runtime' }, { status: 400 })
    }
    return NextResponse.json({ yaml: generateDockerSidecar(runtime) })
  }

  if (action === 'detect') {
    const runtime = body.runtime as RuntimeId
    if (!runtime || !VALID_RUNTIMES.has(runtime)) {
      return NextResponse.json({ error: 'Invalid runtime' }, { status: 400 })
    }
    const status = detectRuntime(runtime)
    return NextResponse.json({ status: { ...status, evidence: runtimeEvidence(status) } })
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
}
