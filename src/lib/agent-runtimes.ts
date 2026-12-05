import crypto from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { config } from './config'
import { runCommand, runOpenClaw } from './command'
import { scanForInjection } from './injection-guard'
import { isHermesInstalled, isHermesGatewayRunning, clearHermesDetectionCache } from './hermes-sessions'
import { isOpenCodeInstalled, getOpenCodeVersion, scanOpenCodeSessions } from './opencode-sessions'
import { logger } from './logger'
import { getDispatchModelId, getModelByAlias } from './models'
import {
  isValidInstallerSha256,
  resolvePinnedUserToolSpec,
  runtimeInstallsEnabled,
  verifyInstallerSha256,
} from './runtime-install-security'

export { runtimeInstallsEnabled } from './runtime-install-security'

// ---------------------------------------------------------------------------
// Security review for downloaded installer scripts
// ---------------------------------------------------------------------------

interface ScriptReviewResult {
  safe: boolean
  detail: string
}

/**
 * Download installer script to a secure temp dir, run regex-based injection
 * scan, and optionally request an AI security review via the Claude API.
 *
 * Returns the temp script path on success so the caller can execute it.
 * On failure, cleans up and returns null.
 */
async function downloadAndReviewScript(
  url: string,
  expectedSha256: string,
  job: InstallJob,
  env: NodeJS.ProcessEnv,
  /**
   * Rule IDs to treat as non-blocking for this call site only, because a human
   * has already read every match in the pinned (SHA-256-verified) script and
   * confirmed each one is inert help text (heredoc/echo), never executed code.
   * Does not affect scanForInjection() itself or any other call site.
   */
  manuallyReviewedRuleIds: string[] = [],
): Promise<{ scriptPath: string; tempDir: string } | null> {
  if (!isValidInstallerSha256(expectedSha256)) {
    job.output += '> SECURITY: Installer blocked because no valid SHA-256 digest is configured.\n'
    return null
  }

  // 1. Download to unpredictable temp dir (prevents symlink race)
  const tempDir = mkdtempSync(join(tmpdir(), 'mc-install-'))
  const scriptPath = join(tempDir, 'install.sh')

  const hasCurl = await runCommand('which', ['curl'], { timeoutMs: 5_000 })
    .then(r => r.code === 0).catch(() => false)
  const dlCmd = hasCurl
    ? ['curl', ['-fsSL', '-o', scriptPath, url]] as const
    : ['wget', ['-qO', scriptPath, url]] as const

  job.output += `> Downloading installer from ${url}...\n`
  try {
    const dl = await runCommand(dlCmd[0], [...dlCmd[1]], { timeoutMs: 60_000, env })
    if (dl.code !== 0) {
      job.output += `> Download failed (exit ${dl.code})\n`
      rmSync(tempDir, { recursive: true, force: true })
      return null
    }
  } catch (err: any) {
    job.output += `> Download error: ${err.message}\n`
    rmSync(tempDir, { recursive: true, force: true })
    return null
  }

  // 2. Read and scan with injection guard (regex baseline)
  let installerBytes: Buffer
  let content: string
  try {
    installerBytes = readFileSync(scriptPath)
    content = installerBytes.toString('utf8')
  } catch {
    job.output += '> Failed to read downloaded script\n'
    rmSync(tempDir, { recursive: true, force: true })
    return null
  }

  if (!content.trim()) {
    job.output += '> Downloaded script is empty\n'
    rmSync(tempDir, { recursive: true, force: true })
    return null
  }

  const digest = verifyInstallerSha256(installerBytes, expectedSha256)
  if (!digest.valid) {
    job.output += `> SECURITY: Installer SHA-256 mismatch (received ${digest.actualSha256}).\n`
    rmSync(tempDir, { recursive: true, force: true })
    return null
  }
  job.output += `> Verified installer SHA-256: ${digest.actualSha256}\n`

  const regexReport = scanForInjection(content, { context: 'shell' })
  if (!regexReport.safe) {
    const criticals = regexReport.matches.filter(m => m.severity === 'critical')
    const waived = criticals.filter(m => manuallyReviewedRuleIds.includes(m.rule))
    const blocking = criticals.filter(m => !manuallyReviewedRuleIds.includes(m.rule))
    if (waived.length > 0) {
      job.output += '> SECURITY: Manually pre-approved matches (verified as inert help text, not executed code):\n'
      for (const m of waived) {
        job.output += `>   [${m.rule}] ${m.description}: ${m.matched}\n`
      }
    }
    if (blocking.length > 0) {
      job.output += '> SECURITY: Downloaded script blocked by injection guard:\n'
      for (const m of blocking) {
        job.output += `>   [${m.rule}] ${m.description}: ${m.matched}\n`
      }
      rmSync(tempDir, { recursive: true, force: true })
      return null
    }
  }

  // 3. AI security review (if ANTHROPIC_API_KEY is available)
  const aiReview = await reviewScriptWithAI(content, url)
  if (aiReview && !aiReview.safe) {
    job.output += `> SECURITY: AI review flagged the downloaded script:\n>   ${aiReview.detail}\n`
    rmSync(tempDir, { recursive: true, force: true })
    return null
  }
  if (aiReview?.safe) {
    job.output += '> Security review passed (regex + AI)\n'
  } else {
    job.output += '> Security review passed (regex only — set ANTHROPIC_API_KEY for AI review)\n'
  }

  return { scriptPath, tempDir }
}

/**
 * Ask Claude to review a shell script for malicious content.
 * Returns null if ANTHROPIC_API_KEY is not set (graceful skip).
 */
/** Script review uses the catalog's Sonnet entry so retired model IDs don't linger here. */
export function scriptReviewModelId(): string {
  const entry = getModelByAlias('sonnet')
  return entry && entry.provider === 'anthropic' ? getDispatchModelId(entry) : 'claude-sonnet-4-6'
}

async function reviewScriptWithAI(script: string, sourceUrl: string): Promise<ScriptReviewResult | null> {
  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim()
  if (!apiKey) return null

  // Limit to first 100KB to control cost
  const truncated = script.length > 100_000 ? script.slice(0, 100_000) + '\n# ... truncated ...' : script

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: scriptReviewModelId(),
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: `You are a security auditor. Analyze this shell script downloaded from ${sourceUrl} for malicious behavior.

Check for: backdoors, data exfiltration (curl/wget to unexpected URLs), credential harvesting, reverse shells, crypto miners, hidden commands in base64/hex, privilege escalation beyond what an installer needs, modification of SSH keys or system auth, phoning home to unexpected domains.

An installer script is EXPECTED to: download binaries, create directories, modify PATH, install packages. These are NOT malicious.

Respond with EXACTLY one line:
- "SAFE: <brief reason>" if the script is a legitimate installer
- "UNSAFE: <brief description of the threat>" if malicious behavior is found

Script:
\`\`\`bash
${truncated}
\`\`\``,
        }],
      }),
    })

    if (!res.ok) {
      logger.warn({ status: res.status }, 'AI script review failed — skipping')
      return null
    }

    const data = await res.json() as { content: Array<{ type: string; text?: string }> }
    const text = data.content?.find(b => b.type === 'text')?.text?.trim() || ''

    const verdict = parseScriptReviewVerdict(text)
    if (!verdict) logger.warn('AI script review returned an inconclusive verdict — skipping')
    return verdict
  } catch (err: any) {
    logger.warn({ err: err.message }, 'AI script review error — skipping')
    return null
  }
}

export function parseScriptReviewVerdict(text: string): ScriptReviewResult | null {
  const verdict = text.trim()
  if (verdict.startsWith('UNSAFE:')) return { safe: false, detail: verdict }
  if (verdict.startsWith('SAFE:')) return { safe: true, detail: verdict }
  return null
}

export type RuntimeId = 'openclaw' | 'hermes' | 'claude' | 'codex' | 'opencode'
export type DeploymentMode = 'local' | 'docker'

export interface RuntimeStatus {
  id: RuntimeId
  name: string
  description: string
  installed: boolean
  version: string | null
  running: boolean
  authRequired: boolean
  authHint: string
  authenticated: boolean
}

export interface InstallJob {
  id: string
  runtime: RuntimeId
  mode: DeploymentMode
  status: 'pending' | 'running' | 'success' | 'failed'
  output: string
  error: string | null
  startedAt: number
  finishedAt: number | null
}

export interface RuntimeMeta {
  name: string
  description: string
  authRequired: boolean
  authHint: string
}

const RUNTIME_META: Record<RuntimeId, RuntimeMeta> = {
  openclaw: {
    name: 'OpenClaw',
    description: 'Multi-agent orchestration with gateway, sessions, and memory.',
    authRequired: false,
    authHint: '',
  },
  hermes: {
    name: 'Hermes Agent',
    description: 'Self-improving AI agent with learning loop, skills, and multi-platform messaging.',
    authRequired: true,
    authHint: 'Run "hermes setup" or configure via Mission Control.',
  },
  claude: {
    name: 'Claude Code',
    description: 'Anthropic CLI agent for software engineering tasks.',
    authRequired: true,
    authHint: 'Run "claude login" after install to authenticate.',
  },
  codex: {
    name: 'Codex CLI',
    description: 'OpenAI CLI agent for code generation and editing.',
    authRequired: true,
    authHint: 'Run "codex auth" after install to authenticate.',
  },
  opencode: {
    name: 'OpenCode',
    description: 'AI coding agent for the terminal with local SQLite-backed session storage.',
    authRequired: false,
    authHint: '',
  },
}

export function getRuntimeMeta(id: RuntimeId): RuntimeMeta | undefined {
  return RUNTIME_META[id]
}

/**
 * Declared capability depth per runtime adapter (#900, manifests slice).
 *
 * These are properties of the adapter integration code in this repository —
 * declared per adapter version, never probed from the host. Detection
 * (installed/running/authenticated) answers "is it here"; a manifest answers
 * "what can Mission Control honestly do through it". Every `true` must cite a
 * shipping code path; when in doubt, declare `false` — the whole point of the
 * matrix is that missing depth is visible instead of implied.
 */
export interface RuntimeCapabilities {
  /** MC can dispatch tasks through this adapter. */
  dispatch: boolean
  /** Dispatch can resume/fork a persistent per-agent session. */
  session_resume: boolean
  /** PTY attachment to live runtime sessions. */
  pty: boolean
  /** Per-dispatch working-directory control. */
  workspace_cwd: boolean
  /** Per-dispatch tool allowlist enforcement. */
  tool_policy: boolean
  /** Per-dispatch execution budget caps. */
  budget_cap: boolean
  /** Machine-readable dispatch output (not prose scraping). */
  structured_output: boolean
  /** Adapter reports the runtime's canonical skills inventory. */
  skills_inventory: boolean
  receipts: {
    diff: boolean
    tests: boolean
    artifact: boolean
    browser: boolean
    /** Token/cost telemetry captured from dispatched runs. */
    telemetry: boolean
  }
}

const NO_RECEIPTS = { diff: false, tests: false, artifact: false, browser: false, telemetry: false }

export const RUNTIME_CAPABILITIES: Record<RuntimeId, RuntimeCapabilities> = {
  openclaw: {
    dispatch: true, // gateway `agent` invoke + chat.send (task-dispatch.ts)
    session_resume: true, // tasks.metadata.target_session routes to a live gateway session
    pty: true, // PTY setup route attaches to gateway sessions
    workspace_cwd: false,
    tool_policy: false,
    budget_cap: false,
    structured_output: false,
    skills_inventory: false, // MC scans file roots itself; the gateway does not report canonical inventory
    receipts: { ...NO_RECEIPTS, telemetry: true }, // gateway session token stats
  },
  hermes: {
    dispatch: false, // no dispatcher branch; runtime_type: 'hermes' provisions profiles only
    session_resume: false,
    pty: false,
    workspace_cwd: false,
    tool_policy: false,
    budget_cap: false,
    structured_output: false,
    skills_inventory: false, // pending upstream hermes-agent#71274 (`skills list --json`)
    receipts: { ...NO_RECEIPTS },
  },
  claude: {
    dispatch: true, // callClaudeViaCli
    session_resume: true, // #602: per-agent base session, resume/fork per task
    pty: false,
    workspace_cwd: true, // #720 sandbox cwd
    tool_policy: true, // #720 --allowedTools
    budget_cap: true, // #720 --max-budget-usd
    structured_output: true, // --output-format json
    skills_inventory: false,
    receipts: { ...NO_RECEIPTS, telemetry: true }, // usage tokens recorded per dispatch
  },
  codex: {
    dispatch: true, // callCodexViaCli
    session_resume: false,
    pty: false,
    workspace_cwd: false,
    tool_policy: false,
    budget_cap: false,
    structured_output: false,
    skills_inventory: false,
    receipts: { ...NO_RECEIPTS },
  },
  opencode: {
    dispatch: false, // read-only session scanner; no dispatch path
    session_resume: false,
    pty: false,
    workspace_cwd: false,
    tool_policy: false,
    budget_cap: false,
    structured_output: false,
    skills_inventory: false,
    receipts: { ...NO_RECEIPTS },
  },
}

export function getRuntimeCapabilities(id: RuntimeId): RuntimeCapabilities {
  return RUNTIME_CAPABILITIES[id]
}

// ---------------------------------------------------------------------------
// In-memory job store — ephemeral, not persisted across restarts
// ---------------------------------------------------------------------------

const installJobs = new Map<string, InstallJob>()

// Clean up old jobs (>1 hour) periodically
function pruneJobs() {
  const cutoff = Date.now() - 3600_000
  for (const [id, job] of installJobs) {
    if (job.finishedAt && job.finishedAt < cutoff) installJobs.delete(id)
  }
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function detectOpenClaw(): RuntimeStatus {
  const meta = RUNTIME_META.openclaw
  let installed = false
  let version: string | null = null
  let running = false

  // Check config file existence
  if (config.openclawConfigPath && existsSync(config.openclawConfigPath)) {
    installed = true
  }

  // Try to get version
  try {
    const result = require('node:child_process').spawnSync(
      config.openclawBin || 'openclaw',
      ['--version'],
      { stdio: 'pipe', timeout: 3000 }
    )
    if (result.status === 0) {
      installed = true
      version = (result.stdout?.toString() || '').trim() || null
    }
  } catch {
    // binary not found
  }

  // Check if gateway port is listening (simple sync check)
  try {
    const net = require('node:net')
    const socket = new net.Socket()
    socket.setTimeout(500)
    new Promise<boolean>((resolve) => {
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => { socket.destroy(); resolve(false) })
      socket.once('timeout', () => { socket.destroy(); resolve(false) })
      socket.connect(config.gatewayPort, config.gatewayHost)
    })
    // We can't await here synchronously, so just check config existence for "running"
    running = installed
  } catch {
    // ignore
  }

  return { id: 'openclaw', ...meta, installed, version, running, authenticated: true }
}

function detectHermes(): RuntimeStatus {
  const meta = RUNTIME_META.hermes
  const installed = isHermesInstalled()
  let version: string | null = null

  if (installed) {
    try {
      const path = require('node:path')
      const homeDir = require('node:os').homedir()
      const dataDir = path.resolve(config.dataDir || '.data')
      const candidates = [
        process.env.HERMES_BIN,
        path.join(dataDir, '.local', 'bin', 'hermes'),
        path.join(homeDir, '.local', 'bin', 'hermes'),
        path.join(homeDir, '.hermes', 'hermes-agent', 'venv', 'bin', 'hermes'),
        'hermes-agent',
        'hermes',
      ].filter(Boolean) as string[]
      // hermes --version exits non-zero but stdout contains the version banner
      for (const bin of candidates) {
        try {
          if (bin.startsWith('/') && !existsSync(bin)) continue
          const result = require('node:child_process').spawnSync(bin, ['--version'], { stdio: 'pipe', timeout: 5000 })
          const out = (result.stdout?.toString() || '') + (result.stderr?.toString() || '')
          const match = out.match(/Hermes Agent v([\d.]+)/)
          if (match) {
            version = match[1]
            break
          }
        } catch { continue }
      }
    } catch {
      // ignore
    }
  }

  const running = installed && isHermesGatewayRunning()

  // Check if hermes has a provider/model configured
  let authenticated = false
  if (installed) {
    try {
      const homeDir = require('node:os').homedir()
      const configPath = join(homeDir, '.hermes', 'config.yaml')
      if (existsSync(configPath)) {
        const raw = require('node:fs').readFileSync(configPath, 'utf8')
        // Has a model configured = considered authenticated/configured
        authenticated = /^model:\s*\S+/m.test(raw)
      }
    } catch {
      // ignore
    }
  }

  return { id: 'hermes', ...meta, installed, version, running, authenticated }
}

// Anything cmd.exe would interpret rather than treat as part of a path. A resolved path containing
// one of these is never handed to a shell, even when it points at a real file on disk.
const SHELL_METACHARACTERS = /[&|<>^"'`;()!%\n\r]/

function detectBinary(bins: string[], versionFlag = '--version'): { installed: boolean; version: string | null; resolvedBin: string | null } {
  const { spawnSync } = require('node:child_process')
  const homedir = require('node:os').homedir()
  const path = require('node:path')
  const fs = require('node:fs')
  const isWindows = process.platform === 'win32'

  // On Windows a global npm or pnpm install is a .cmd shim, and CreateProcess cannot execute one
  // directly, so spawnSync fails with ENOENT unless it goes through a shell.
  const executableExts: string[] = isWindows ? ['.cmd', '.exe', '.bat', ''] : ['']

  // A bare name is one with no directory part. The original check only looked for a forward slash,
  // which never matches a Windows path.
  const isBareName = (bin: string) => !bin.includes('/') && !bin.includes(path.sep) && !path.isAbsolute(bin)

  const installDirs = (): string[] => {
    if (isWindows) {
      const appData = process.env.APPDATA || path.join(homedir, 'AppData', 'Roaming')
      const localAppData = process.env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local')
      return [
        path.join(appData, 'npm'),                       // npm global
        path.join(localAppData, 'pnpm'),                 // pnpm global
        path.join(localAppData, 'Yarn', 'bin'),          // yarn global
        path.join(homedir, '.bun', 'bin'),               // bun
      ]
    }
    return [
      path.join(homedir, '.local', 'bin'),
      path.join('/usr', 'local', 'bin'),
      path.join(homedir, 'Library', 'pnpm'),  // macOS pnpm global
      path.join(homedir, '.npm-global', 'bin'),
    ]
  }

  // Expand bare binary names with common install locations that may not be on PATH
  const candidates: string[] = []
  for (const bin of bins) {
    if (isBareName(bin)) {
      for (const dir of installDirs()) {
        for (const ext of executableExts) {
          candidates.push(path.join(dir, bin + ext))
        }
      }
    }
    candidates.push(bin)
  }

  for (const bin of candidates) {
    try {
      // A shim is only ever run through a shell when it is a real file on disk AND its path
      // carries nothing a shell would reinterpret. config.openclawBin reaches this function from
      // user configuration, so `shell: true` is never applied to an unresolved name.
      const onDisk = path.isAbsolute(bin) && fs.existsSync(bin)
      const needsShell = isWindows && onDisk && /\.(cmd|bat)$/i.test(bin) && !SHELL_METACHARACTERS.test(bin)
      const result = spawnSync(bin, [versionFlag], { stdio: 'pipe', timeout: 3000, shell: needsShell })
      if (result.status === 0) {
        // Extract first meaningful line as version (skip wrapper/logging noise like [lacp])
        const rawOutput = (result.stdout?.toString() || '').trim()
        const versionLine = rawOutput.split('\n').find((l: string) => l.trim() && !l.trim().startsWith('['))?.trim() || rawOutput.split('\n')[0]?.trim() || null
        return { installed: true, version: versionLine, resolvedBin: bin }
      }
    } catch { continue }
  }
  return { installed: false, version: null, resolvedBin: null }
}

function detectClaude(): RuntimeStatus {
  const meta = RUNTIME_META.claude
  const { installed, version, resolvedBin } = detectBinary(['claude'])

  // Detect Claude Code authentication. Claude supports two auth modes:
  //
  // 1. claude.ai subscription (OAuth): stores account info in ~/.claude.json
  //    under the `oauthAccount` key. No credential file is written inside
  //    ~/.claude/ — the managed key lives in memory/keychain.
  //
  // 2. Anthropic Console (API key): may store a `claudeAiOauth` token in
  //    ~/.claude/.credentials.json (created by older versions) or simply
  //    rely on the ANTHROPIC_API_KEY env var.
  //
  // Strategy: check ~/.claude.json first (most common), then
  // ~/.claude/.credentials.json, then fall back to `claude auth status --json`.
  let authenticated = false
  if (installed) {
    try {
      const homedir = require('node:os').homedir()
      const path = require('node:path')
      const fs = require('node:fs')

      // Primary: ~/.claude.json (claude.ai subscription login)
      const claudeJsonPath = path.join(homedir, '.claude.json')
      if (existsSync(claudeJsonPath)) {
        const parsed = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'))
        if (parsed.oauthAccount?.emailAddress) {
          authenticated = true
        }
      }

      // Secondary: ~/.claude/.credentials.json (API key / older OAuth flow)
      if (!authenticated) {
        const credPath = path.join(homedir, '.claude', '.credentials.json')
        if (existsSync(credPath)) {
          const parsed = JSON.parse(fs.readFileSync(credPath, 'utf8'))
          authenticated = !!(parsed.claudeAiOauth?.accessToken || parsed.apiKey)
        }
      }
    } catch {
      // ignore parse errors
    }

    // Fallback: run `claude auth status --json` (covers env-var API key auth
    // and any future auth mechanisms that don't write a file)
    if (!authenticated) {
      try {
        const { spawnSync } = require('node:child_process')
        const result = spawnSync(resolvedBin || 'claude', ['auth', 'status', '--json'], {
          stdio: 'pipe',
          timeout: 5000,
        })
        if (result.status === 0) {
          const json = JSON.parse(result.stdout?.toString() || '{}')
          authenticated = json.loggedIn === true
        }
      } catch {
        // ignore — binary may not support --json flag in older versions
      }
    }
  }

  return { id: 'claude', ...meta, installed, version, running: false, authenticated }
}

function detectCodex(): RuntimeStatus {
  const meta = RUNTIME_META.codex
  const { installed, version } = detectBinary(['codex', 'codex-cli'])

  // Codex CLI authenticates via OPENAI_API_KEY env var or config files
  let authenticated = false
  if (installed) {
    try {
      const homedir = require('node:os').homedir()
      const path = require('node:path')
      authenticated = !!process.env.OPENAI_API_KEY
        || existsSync(path.join(homedir, '.codex', 'auth.json'))
        || existsSync(path.join(homedir, '.codex', 'config.json'))
        || existsSync(path.join(homedir, '.config', 'codex', 'config.json'))
    } catch {
      // ignore
    }
  }

  return { id: 'codex', ...meta, installed, version, running: false, authenticated }
}

function detectOpenCode(): RuntimeStatus {
  const meta = RUNTIME_META.opencode
  const installed = isOpenCodeInstalled()
  const version = installed ? getOpenCodeVersion() : null
  const running = installed ? scanOpenCodeSessions(10).some((session) => session.isActive) : false

  return { id: 'opencode', ...meta, installed, version, running, authenticated: installed }
}

const DETECTORS: Record<RuntimeId, () => RuntimeStatus> = {
  openclaw: detectOpenClaw,
  hermes: detectHermes,
  claude: detectClaude,
  codex: detectCodex,
  opencode: detectOpenCode,
}

/**
 * MC_DISABLE_RUNTIME_SCAN=1 skips executing local binaries for version and
 * auth probes. Use it for demo instances, screenshots, and CI, or wherever
 * the dashboard should not read tool versions off the host machine.
 */
function runtimeScanDisabled(): boolean {
  const raw = (process.env.MC_DISABLE_RUNTIME_SCAN || '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function undetectedStub(id: RuntimeId): RuntimeStatus {
  const meta = RUNTIME_META[id]
  return {
    id,
    name: meta?.name || id,
    description: meta?.description || '',
    installed: false,
    version: null,
    running: false,
    authRequired: meta?.authRequired ?? false,
    authHint: meta?.authHint || '',
    authenticated: false,
  }
}

export function detectRuntime(id: RuntimeId): RuntimeStatus {
  if (runtimeScanDisabled()) return undetectedStub(id)
  const detector = DETECTORS[id]
  return detector ? detector() : { id, name: id, description: '', installed: false, version: null, running: false, authRequired: false, authHint: '', authenticated: false }
}

export function detectAllRuntimes(): RuntimeStatus[] {
  if (runtimeScanDisabled()) return (Object.keys(DETECTORS) as RuntimeId[]).map(undetectedStub)
  return Object.values(DETECTORS).map(fn => fn())
}

// ---------------------------------------------------------------------------
// Installation (background jobs)
// ---------------------------------------------------------------------------

export function startInstall(runtime: RuntimeId, mode: DeploymentMode): InstallJob {
  pruneJobs()

  const job: InstallJob = {
    id: crypto.randomUUID(),
    runtime,
    mode,
    status: 'running',
    output: '',
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  }

  installJobs.set(job.id, job)

  if (mode === 'docker') {
    // Docker mode doesn't actually install — just returns the sidecar YAML
    job.output = generateDockerSidecar(runtime)
    job.status = 'success'
    job.finishedAt = Date.now()
    return job
  }

  // Local install — run in background
  const INSTALL_FNS: Record<RuntimeId, (job: InstallJob) => Promise<void>> = {
    openclaw: installOpenClawLocal,
    hermes: installHermesLocal,
    claude: installClaudeLocal,
    codex: installCodexLocal,
    opencode: installOpenCodeLocal,
  }
  const installFn = INSTALL_FNS[runtime] || installOpenClawLocal
  installFn(job).catch((err) => {
    job.status = 'failed'
    job.error = String(err?.message || err)
    job.finishedAt = Date.now()
    logger.error({ err, runtime }, 'Agent runtime install failed')
  })

  return job
}

// ---------------------------------------------------------------------------
// Install environment — Docker runs as non-root with HOME=/nonexistent
// ---------------------------------------------------------------------------

function getInstallEnv(): NodeJS.ProcessEnv {
  const path = require('node:path')
  const { mkdirSync } = require('node:fs')
  const dataDir = path.resolve(config.dataDir || '.data')
  const npmPrefix = path.join(dataDir, '.npm-global')
  const homedir = !process.env.HOME || process.env.HOME === '/nonexistent'
    ? dataDir
    : process.env.HOME

  try { mkdirSync(npmPrefix, { recursive: true }) } catch {}
  try { mkdirSync(path.join(homedir, '.npm'), { recursive: true }) } catch {}

  // Include common install destinations in PATH so tools installed by
  // sub-installers (e.g., uv installing Python to ~/.local/bin) are found
  const localBin = path.join(homedir, '.local', 'bin')
  try { mkdirSync(localBin, { recursive: true }) } catch {}

  return {
    ...process.env,
    HOME: homedir,
    npm_config_prefix: npmPrefix,
    npm_config_cache: path.join(homedir, '.npm'),
    PATH: `${localBin}:${npmPrefix}/bin:${homedir}/bin:/usr/local/bin:${process.env.PATH || ''}`,
  }
}

async function runInstallCmd(cmd: string, args: string[], job: InstallJob): Promise<boolean> {
  const env = getInstallEnv()
  job.output += `> ${cmd} ${args.join(' ')}\n`
  try {
    const result = await runCommand(cmd, args, { timeoutMs: 300_000, env })
    if (result.stdout) job.output += result.stdout + '\n'
    if (result.stderr) job.output += result.stderr + '\n'
    return result.code === 0
  } catch (err: any) {
    job.output += `> Error: ${err?.message || 'command not found'}\n`
    return false
  }
}

async function installOpenClawLocal(job: InstallJob): Promise<void> {
  job.output += '> Installing OpenClaw...\n'
  const env = {
    ...getInstallEnv(),
    NONINTERACTIVE: '1',
    CI: '1',
  }
  try {
    // Download, review, then execute from secure temp dir
    const reviewed = await downloadAndReviewScript(
      'https://openclaw.ai/install.sh',
      process.env.MC_OPENCLAW_INSTALLER_SHA256 || '',
      job,
      env,
      // Manually reviewed 2026-09-04: both rules only match this script's own
      // `cat <<EOF` usage banner and `echo` help text (print_usage() and the
      // admin-rights fix hint) recommending how to re-run the installer —
      // never executed. Confirmed against the full 4091-line script pinned by
      // MC_OPENCLAW_INSTALLER_SHA256 above.
      ['cmd-shell-metachar', 'cmd-pipe-download'],
    )
    if (!reviewed) {
      job.status = 'failed'
      job.error = 'Installer download or security review failed'
      job.finishedAt = Date.now()
      return
    }

    let result
    try {
      // The real installer (openclaw.ai/install.sh) has no --non-interactive
      // flag — that was written against the previous (dead get.openclaw.dev)
      // installer. Its real equivalent is --no-onboard (see --help output).
      // NONINTERACTIVE=1 / CI=1 in env already suppress any TTY prompts.
      result = await runCommand('bash', [reviewed.scriptPath, '--no-onboard'], {
        timeoutMs: 300_000, env,
        onData: (chunk) => { job.output += chunk },
      })
    } finally {
      rmSync(reviewed.tempDir, { recursive: true, force: true })
    }

    // Verify the binary actually exists after install
    const { installed: verified } = detectBinary([config.openclawBin || 'openclaw'])

    if (result.code === 0 && verified) {
      job.output += '\n> OpenClaw installed. Running initial setup...\n'
      try {
        const onboard = await runCommand('openclaw', ['onboard', '--non-interactive'], { timeoutMs: 60_000, env })
        if (onboard.stdout) job.output += onboard.stdout + '\n'
        if (onboard.stderr) job.output += onboard.stderr + '\n'
      } catch {
        job.output += '> Note: "openclaw onboard" skipped (run manually if needed).\n'
      }
      job.status = 'success'
      job.output += '\n> OpenClaw installed successfully.\n'
    } else if (result.code === 0 && !verified) {
      job.status = 'failed'
      job.error = 'Install command succeeded but openclaw binary was not found. curl may not be installed.'
      job.output += '\n> Install command ran but openclaw was not detected. Is curl installed?\n'
    } else {
      job.status = 'failed'
      job.error = `Install exited with code ${result.code}`
      job.output += `\n> Install failed (exit code ${result.code}).\n`
    }
  } catch (err: any) {
    job.status = 'failed'
    job.error = err?.message || 'Unknown error'
    job.output += `\n> Error: ${job.error}\n`
  }
  job.finishedAt = Date.now()
}

async function installHermesLocal(job: InstallJob): Promise<void> {
  job.output += '> Installing Hermes Agent via official installer...\n'
  const env = {
    ...getInstallEnv(),
    // Non-interactive: prevent installer from reading /dev/tty
    HERMES_NONINTERACTIVE: '1',
    NONINTERACTIVE: '1',
    CI: '1',
    DEBIAN_FRONTEND: 'noninteractive',
  }
  try {
    const hermesUrl = 'https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh'

    // Download, review, then execute from secure temp dir
    const reviewed = await downloadAndReviewScript(
      hermesUrl,
      process.env.MC_HERMES_INSTALLER_SHA256 || '',
      job,
      env,
      // Manually reviewed 2026-09-05 against the FULL 3890-line script pinned by
      // MC_HERMES_INSTALLER_SHA256 above -- every occurrence of both rules, not
      // only the first one the scanner reports:
      //   cmd-pipe-download: all 6 matches are comments documenting the public
      //     curl-pipe-bash one-liner (lines 9, 12, 86, 579, 1405, 2940). None of
      //     them is executed.
      //   cmd-shell-metachar: the same comments plus ordinary command
      //     substitution -- mktemp, dirname, node --version, and the curl that
      //     reads the nodejs.org index to resolve a tarball name. No dynamically
      //     fetched code.
      // The script's one real download-and-run -- the cua-driver installer,
      // which pipes an unpinned third-party script into /bin/bash and which
      // cmd-pipe-download misses because of the absolute interpreter path -- is
      // NOT waived: it is disabled with --skip-computer-use below.
      // Note also that scanForInjection() caps at 50 000 chars (about line 1249
      // of this 169 KB script), so the SHA-256 pin, not the regex scan, is what
      // covers the remainder.
      ['cmd-shell-metachar', 'cmd-pipe-download'],
    )
    if (!reviewed) {
      job.status = 'failed'
      job.error = 'Installer download or security review failed'
      job.finishedAt = Date.now()
      return
    }

    // Patch /dev/tty check for non-TTY environments before running
    await runCommand('sed', ['-i.bak', 's/\\[ -e \\/dev\\/tty \\]/false/g', reviewed.scriptPath], { timeoutMs: 5_000 }).catch(() => {})

    let result
    try {
      // --skip-computer-use: the cua-driver step pipes an unpinned third-party
      // script (raw.githubusercontent.com/trycua/cua) straight into /bin/bash,
      // which would defeat the SHA-256 pinning this code path exists for. That
      // driver only powers desktop control, which is meaningless on a headless
      // server; an operator who wants it can still run "hermes computer-use
      // install" explicitly.
      result = await runCommand('bash', [reviewed.scriptPath, '--skip-setup', '--skip-computer-use'], {
        timeoutMs: 600_000, env,
        onData: (chunk) => { job.output += chunk },
      })
    } finally {
      rmSync(reviewed.tempDir, { recursive: true, force: true })
    }

    // Verify install actually worked — check for the binary
    clearHermesDetectionCache()
    logger.info({ dataDir: config.dataDir, homeDir: require('node:os').homedir() }, 'Verifying hermes install...')
    const verified = isHermesInstalled()
    logger.info({ verified }, 'Hermes install verification result')

    if (result.code === 0 && verified) {
      job.status = 'success'
      job.output += '\n> Hermes Agent installed successfully.\n'
      job.output += '> Run "hermes" to start chatting, or "hermes setup" for full configuration.\n'
    } else if (result.code === 0 && !verified) {
      job.status = 'failed'
      job.error = 'Install command succeeded but hermes binary was not found. curl may not be installed.'
      job.output += '\n> Install command ran but hermes was not detected. Is curl installed?\n'
    } else {
      job.status = 'failed'
      job.error = `Installer exited with code ${result.code}`
      job.output += `\n> Install failed (exit code ${result.code}).\n`
    }
  } catch (err: any) {
    job.status = 'failed'
    job.error = err?.message || 'Unknown error'
    job.output += `\n> Error: ${job.error}\n`
  }
  job.finishedAt = Date.now()
}

async function installClaudeLocal(job: InstallJob): Promise<void> {
  job.output += '> Installing Claude Code...\n'
  const resolved = resolvePinnedUserToolSpec('claude')
  if ('error' in resolved) {
    job.status = 'failed'
    job.error = resolved.error
    job.output += `> SECURITY: ${resolved.error}\n`
  } else if (await runInstallCmd('npm', ['install', '-g', resolved.spec], job)) {
    job.status = 'success'
    job.output += '\n> Claude Code installed successfully.\n'
    job.output += '> Run "claude login" to authenticate.\n'
  } else {
    job.status = 'failed'
    job.error = 'npm install failed — see output above'
  }
  job.finishedAt = Date.now()
}

async function installCodexLocal(job: InstallJob): Promise<void> {
  job.output += '> Installing Codex CLI...\n'
  const resolved = resolvePinnedUserToolSpec('codex')
  if ('error' in resolved) {
    job.status = 'failed'
    job.error = resolved.error
    job.output += `> SECURITY: ${resolved.error}\n`
  } else if (await runInstallCmd('npm', ['install', '-g', resolved.spec], job)) {
    job.status = 'success'
    job.output += '\n> Codex CLI installed successfully.\n'
    job.output += '> Run "codex auth" to authenticate.\n'
  } else {
    job.status = 'failed'
    job.error = 'npm install failed — see output above'
  }
  job.finishedAt = Date.now()
}

async function installOpenCodeLocal(job: InstallJob): Promise<void> {
  job.output += '> Installing OpenCode...\n'
  if (await runInstallCmd('brew', ['install', 'opencode'], job)) {
    job.status = 'success'
    job.output += '\n> OpenCode installed successfully.\n'
  } else {
    job.status = 'failed'
    job.error = 'brew install failed — see output above'
  }
  job.finishedAt = Date.now()
}

export function getInstallJob(id: string): InstallJob | null {
  return installJobs.get(id) ?? null
}

export function getActiveJobs(): InstallJob[] {
  pruneJobs()
  return [...installJobs.values()]
}

// ---------------------------------------------------------------------------
// Docker sidecar templates
// ---------------------------------------------------------------------------

export function generateDockerSidecar(runtime: RuntimeId): string {
  if (runtime === 'openclaw') {
    return `  # OpenClaw Gateway sidecar
  openclaw-gateway:
    image: ghcr.io/openclaw/openclaw:latest
    container_name: openclaw-gateway
    ports:
      - "\${OPENCLAW_GATEWAY_PORT:-18789}:18789"
    volumes:
      - openclaw-data:/root/.openclaw
    networks:
      - mc-net
    restart: unless-stopped

# Add to volumes section:
#   openclaw-data:`
  }

  if (runtime === 'opencode') {
    return `# OpenCode does not provide an official sidecar template yet.
# Install it locally with Homebrew or your preferred package manager,
# then let Mission Control discover sessions from ~/.local/share/opencode.`
  }

  return `  # Hermes Agent sidecar
  hermes-agent:
    image: ghcr.io/nousresearch/hermes-agent:latest
    container_name: hermes-agent
    environment:
      - MC_URL=http://mission-control:\${PORT:-3000}
      - MC_API_KEY=\${API_KEY:-}
    volumes:
      - hermes-data:/root/.hermes
    networks:
      - mc-net
    restart: unless-stopped

# Add to volumes section:
#   hermes-data:`
}
