'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { HermesProvider } from './hermes-provider'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { Button } from '@/components/ui/button'
import { apiFetch, ApiError } from '@/lib/api-client'

interface RuntimeSetupModalProps {
  runtime: 'openclaw' | 'hermes' | 'claude' | 'codex' | 'opencode'
  onClose: () => void
  onComplete: () => void
}

export function RuntimeSetupModal({ runtime, onClose, onComplete }: RuntimeSetupModalProps) {
  const dialog = useFocusTrap(onClose)
  const SetupComponent = {
    openclaw: OpenClawSetup,
    hermes: HermesSetup,
    claude: ClaudeSetup,
    codex: CodexSetup,
    opencode: OpenCodeSetup,
  }[runtime]

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-50 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={`Set up ${runtime}`}
        className="bg-card border border-border rounded-xl max-w-lg min-w-0 w-full max-h-[90dvh] overflow-y-auto shadow-2xl shadow-black/30 [overflow-wrap:anywhere] [&_button]:whitespace-normal [&_button]:h-auto [&_button]:min-h-9 [&_button]:py-1 [&_button]:max-w-full [&_select]:max-w-full [&_pre]:whitespace-pre-wrap">
        <SetupComponent onClose={onClose} onComplete={onComplete} />
      </div>
    </div>
  )
}

function OpenCodeSetup({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  return (
    <div className="p-3 sm:p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-lg font-semibold">Set Up OpenCode</h3>
          <p className="text-xs text-muted-foreground mt-0.5">OpenCode is detected locally and sessions are read from its local SQLite state store.</p>
        </div>
        <button type="button" aria-label="Close setup" onClick={onClose} className="text-muted-foreground hover:text-foreground">
          <svg className="w-5 h-5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>
      <div className="p-4 rounded-lg border border-border/30 bg-secondary/20 text-sm text-muted-foreground space-y-2">
        <p>Mission Control reads OpenCode runtime status from the installed <code>opencode</code> CLI and scans session history from <code>~/.local/share/opencode/*.db</code>.</p>
        <p>Restart OpenCode or create a new OpenCode session if you want Mission Control to pick up fresh session activity immediately.</p>
      </div>
      <div className="flex justify-end mt-4">
        <Button size="sm" onClick={onComplete}>Done</Button>
      </div>
    </div>
  )
}

// ─── OpenClaw Setup ──────────────────────────────────────────────────────

function OpenClawSetup({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  const [step, setStep] = useState<'onboard' | 'verify' | 'done'>('onboard')
  const [running, setRunning] = useState(false)
  const [output, setOutput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [healthStatus, setHealthStatus] = useState<any>(null)

  const runOnboard = useCallback(async () => {
    setRunning(true)
    setError(null)
    setOutput('')
    try {
      // The install result is intentionally ignored (same as the original
      // raw-fetch behavior, which checked neither .ok nor the body). The
      // onboard command runs as part of post-install in agent-runtimes.ts.
      // Swallow any error so we always proceed to the doctor health check.
      try {
        await apiFetch('/api/agent-runtimes', {
          method: 'POST',
          body: JSON.stringify({ action: 'install', runtime: 'openclaw', mode: 'local' }),
        })
      } catch {
        // ignore — original code never inspected the install response
      }
      // Use the doctor endpoint to check health.
      try {
        const data = await apiFetch<{ healthy?: boolean; installed?: boolean; issues?: string[]; summary?: string }>('/api/openclaw/doctor')
        setHealthStatus(data)
        if (data.healthy) {
          setStep('done')
        } else {
          setStep('verify')
          setOutput(
            data.installed === false
              ? data.summary || 'OpenClaw is not installed or not reachable'
              : data.issues?.join('\n') || 'Some issues detected',
          )
        }
      } catch (doctorErr) {
        // Preserve graceful degradation: a non-ok doctor response previously
        // fell through to the verify step rather than surfacing an error.
        if (doctorErr instanceof ApiError) {
          setStep('verify')
        } else {
          throw doctorErr
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Setup failed')
    } finally {
      setRunning(false)
    }
  }, [])

  const runDoctorFix = useCallback(async () => {
    setRunning(true)
    setError(null)
    try {
      const data = await apiFetch<{ success?: boolean }>('/api/openclaw/doctor', {
        method: 'POST',
        body: JSON.stringify({ confirmation: 'fix_openclaw' }),
      })
      if (data.success) {
        setStep('done')
        setOutput('All issues resolved')
      } else {
        setOutput('Fix attempt completed with warnings')
      }
    } catch (err) {
      // Preserve graceful degradation: a non-ok response previously did
      // nothing (no error surfaced), so swallow ApiError here. Only genuine
      // failures (e.g. network) surface an error, as before.
      if (err instanceof ApiError) {
        // no-op — matches the original `if (res.ok)` with no else branch
      } else {
        setError(err instanceof Error ? err.message : 'Doctor fix failed')
      }
    } finally {
      setRunning(false)
    }
  }, [])

  const checkHealth = useCallback(async () => {
    try {
      const data = await apiFetch<{ healthy?: boolean }>('/api/openclaw/doctor')
      setHealthStatus(data)
      if (data.healthy) setStep('done')
    } catch {
      // ignore — a non-ok/failed health check leaves state untouched,
      // matching the original `if (res.ok)` guard with an empty catch.
    }
  }, [])

  useEffect(() => { checkHealth() }, [checkHealth])

  return (
    <div className="p-3 sm:p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-lg font-semibold">Set Up OpenClaw</h3>
          <p className="text-xs text-muted-foreground mt-0.5">Configure the gateway and verify connectivity</p>
        </div>
        <button type="button" aria-label="Close setup" onClick={onClose} className="text-muted-foreground hover:text-foreground">
          <svg className="w-5 h-5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>

      {/* Step indicators */}
      <div className="flex flex-wrap items-center gap-2 mb-6">
        {(['onboard', 'verify', 'done'] as const).map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
              step === s ? 'bg-primary text-primary-foreground' :
              (['onboard', 'verify', 'done'].indexOf(step) > i) ? 'bg-green-500/20 text-green-400' :
              'bg-secondary text-muted-foreground'
            }`}>
              {(['onboard', 'verify', 'done'].indexOf(step) > i) ? (
                <svg className="w-3 h-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M3 8.5l3.5 3.5 6.5-8" /></svg>
              ) : i + 1}
            </div>
            {i < 2 && <div className={`w-8 h-px ${(['onboard', 'verify', 'done'].indexOf(step) > i) ? 'bg-green-500/40' : 'bg-border/30'}`} />}
          </div>
        ))}
      </div>

      {step === 'onboard' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-border/30 bg-secondary/20 space-y-3">
            <div className="flex items-start gap-3">
              <span className="text-lg">1</span>
              <div>
                <p className="text-sm font-medium">Health Check</p>
                <p className="text-xs text-muted-foreground">Run OpenClaw doctor to check gateway configuration and connectivity.</p>
              </div>
            </div>
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}

          {healthStatus?.healthy && (
            <div className="p-3 rounded-lg border border-green-500/30 bg-green-500/5 text-xs text-green-400">
              OpenClaw is healthy and properly configured.
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>Skip</Button>
            <Button size="sm" onClick={runOnboard} disabled={running}>
              {running ? 'Checking...' : 'Run Health Check'}
            </Button>
          </div>
        </div>
      )}

      {step === 'verify' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-amber-500/20 bg-amber-500/5 space-y-2">
            <p className="text-sm font-medium text-amber-400">Issues Detected</p>
            {healthStatus?.issues?.map((issue: string, i: number) => (
              <p key={i} className="text-xs text-muted-foreground">- {issue}</p>
            ))}
            {output && <pre className="text-xs text-muted-foreground/70 whitespace-pre-wrap mt-2">{output}</pre>}
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>Skip for now</Button>
            <Button size="sm" onClick={runDoctorFix} disabled={running}>
              {running ? 'Fixing...' : 'Auto-Fix Issues'}
            </Button>
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-green-500/30 bg-green-500/5 text-center space-y-2">
            <div className="text-2xl">+</div>
            <p className="text-sm font-medium text-green-400">OpenClaw health check passed</p>
            <p className="text-xs text-muted-foreground">Provider access has not been tested.</p>
          </div>

          <div className="flex justify-end">
            <Button size="sm" onClick={onComplete}>Done</Button>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Hermes Setup ────────────────────────────────────────────────────────

function HermesSetup({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  const [step, setStep] = useState<'hook' | 'provider' | 'identity' | 'gateway' | 'ready'>('hook')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hermesStatus, setHermesStatus] = useState<any>(null)
  const [providerSaved, setProviderSaved] = useState(false)
  const [soulContent, setSoulContent] = useState('')
  const fetchStatus = useCallback(async () => {
    try {
      const data = await apiFetch<{ hookInstalled?: boolean }>('/api/hermes')
      setHermesStatus(data)
      if (data.hookInstalled && step === 'hook') {
        setStep('provider')
      }
    } catch {
      // ignore — a non-ok/failed status fetch leaves state untouched,
      // matching the original `if (res.ok)` guard with an empty catch.
    }
  }, [step])

  useEffect(() => { fetchStatus() }, [fetchStatus])

  const installHook = useCallback(async () => {
    setRunning(true)
    setError(null)
    try {
      // On success apiFetch returns the parsed body (unused here, as before).
      // On a non-ok response apiFetch throws ApiError with the parsed body in
      // `payload`; we re-surface `payload.error` to preserve the original
      // "data.error || 'Failed to install hook'" message.
      await apiFetch('/api/hermes', {
        method: 'POST',
        body: JSON.stringify({ action: 'install-hook' }),
      })
      await fetchStatus()
      setStep('provider')
    } catch (err) {
      if (err instanceof ApiError) {
        const payload = err.payload
        const bodyError =
          typeof payload === 'object' && payload !== null && 'error' in payload &&
          typeof (payload as { error: unknown }).error === 'string'
            ? (payload as { error: string }).error
            : null
        setError(bodyError || 'Failed to install hook')
      } else {
        setError(err instanceof Error ? err.message : 'Failed to install hook')
      }
    } finally {
      setRunning(false)
    }
  }, [fetchStatus])

  return (
    <div className="p-3 sm:p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-lg font-semibold">Set Up Hermes</h3>
          <p className="text-xs text-muted-foreground mt-0.5">Connect Hermes agent to Mission Control</p>
        </div>
        <button type="button" aria-label="Close setup" onClick={onClose} className="text-muted-foreground hover:text-foreground">
          <svg className="w-5 h-5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>

      {/* Step indicators */}
      {(() => {
        const steps = ['hook', 'provider', 'identity', 'gateway', 'ready'] as const
        const currentIdx = steps.indexOf(step)
        const labels = ['Hook', 'Provider', 'Identity', 'Gateway', 'Ready']
        return (
          <p className="mb-4 text-sm text-muted-foreground">Step {currentIdx + 1} of {steps.length} · {labels[currentIdx]}</p>
        )
      })()}

      {step === 'hook' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-border/30 bg-secondary/20 space-y-3">
            <p className="text-sm font-medium">Install Mission Control Hook</p>
            <p className="text-xs text-muted-foreground">
              This installs a hook in <code className="text-[11px] bg-black/20 px-1 rounded">~/.hermes/hooks/mission-control/</code> that
              reports agent activity, session events, and status updates to Mission Control.
            </p>
            <div className="text-xs text-muted-foreground/60 space-y-1">
              <p>The hook will:</p>
              <ul className="list-disc list-inside pl-2 space-y-0.5">
                <li>Register Hermes agents automatically on start</li>
                <li>Report session lifecycle events</li>
                <li>Report activity for transcript review</li>
              </ul>
            </div>
          </div>

          {hermesStatus && !hermesStatus.hookInstalled && (
            <div className="p-3 rounded-lg border border-amber-500/20 bg-amber-500/5 text-xs text-amber-400">
              Hook is not installed yet.
            </div>
          )}

          {hermesStatus?.hookInstalled && (
            <div className="p-3 rounded-lg border border-green-500/30 bg-green-500/5 text-xs text-green-400">
              Hook is already installed.
            </div>
          )}

          {error && <p className="text-xs text-red-400">{error}</p>}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>Skip</Button>
            {hermesStatus?.hookInstalled ? (
              <Button size="sm" onClick={() => setStep('provider')}>Next</Button>
            ) : (
              <Button size="sm" onClick={installHook} disabled={running}>
                {running ? 'Installing...' : 'Install Hook'}
              </Button>
            )}
          </div>
        </div>
      )}

      {step === 'provider' && (
        <HermesProvider onBack={onClose} onNext={saved => {
          setProviderSaved(saved)
          setStep('identity')
        }} />
      )}

      {step === 'identity' && (
        <div className="space-y-4">
          <div>
            <p className="text-sm font-medium mb-1">Agent Identity (Optional)</p>
            <p className="text-xs text-muted-foreground">
              Customize how Hermes communicates. This is saved as <code className="text-[11px] bg-black/20 px-1 rounded">~/.hermes/SOUL.md</code>
            </p>
          </div>

          <textarea
            aria-label="Agent identity"
            value={soulContent}
            onChange={(e) => setSoulContent(e.target.value)}
            placeholder="Example: You are a concise technical expert who communicates clearly and directly. You focus on actionable solutions."
            rows={4}
            className="w-full rounded border border-border/40 bg-surface-1 px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground/30 focus:outline-hidden focus:ring-1 focus:ring-primary/30 resize-none"
          />

          <p className="text-[10px] text-muted-foreground/40">
            Leave blank to use the default personality. You can change this anytime.
          </p>

          {error && <p className="text-xs text-red-400">{error}</p>}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setStep('provider')}>Back</Button>
            <Button
              size="sm"
              onClick={async () => {
                if (soulContent.trim()) {
                  try {
                    await apiFetch('/api/hermes', {
                      method: 'POST',
                      body: JSON.stringify({ action: 'set-soul', content: soulContent }),
                    })
                  } catch {
                    // non-critical — result was never inspected; swallow any
                    // error (including apiFetch's throw on non-ok) as before.
                  }
                }
                setStep('gateway')
              }}
            >
              {soulContent.trim() ? 'Save & Continue' : 'Skip'}
            </Button>
          </div>
        </div>
      )}

      {step === 'gateway' && (
        <div className="space-y-4">
          <div>
            <p className="text-sm font-medium mb-1">Gateway & Channels</p>
            <p className="text-xs text-muted-foreground">
              The gateway lets you talk to Hermes from Telegram, Discord, Slack, WhatsApp, and Signal.
            </p>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
            <StatusCard label="Gateway" ok={hermesStatus?.gatewayRunning} subtitle={hermesStatus?.gatewayRunning ? 'Running' : 'Not started'} />
            <StatusCard label="Sessions" value={hermesStatus?.activeSessions || 0} ok={true} />
          </div>

          <div className="p-3 rounded-lg border border-border/20 bg-secondary/10 text-xs space-y-2.5">
            <p className="font-medium text-foreground/80">Set up messaging channels:</p>

            <div className="space-y-2.5">
              <CopyableCommand command="hermes status" label="Check status" runnable />
              <CopyableCommand command="hermes doctor" label="Diagnose" runnable />
              <p className="text-[10px] text-muted-foreground/50 mt-2">
                The messaging gateway requires an interactive terminal to configure platforms (Telegram, Discord, Slack, WhatsApp, Signal).
                Run in a terminal:
              </p>
              <div className="bg-black/20 rounded px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground/60 space-y-0.5">
                <p>$ hermes gateway setup  <span className="text-muted-foreground/30"># configure platforms</span></p>
                <p>$ hermes gateway run    <span className="text-muted-foreground/30"># start in foreground (Docker, no systemd)</span></p>
                <p>$ hermes gateway start  <span className="text-muted-foreground/30"># install as service (bare metal, requires systemd)</span></p>
              </div>
            </div>

            <div className="mt-2 pt-2 border-t border-border/10">
              <p className="text-muted-foreground/50 text-[10px]">
                Supported: Telegram, Discord, Slack, WhatsApp, Signal, Email.
                Each platform needs a bot token — run gateway setup for guided configuration.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setStep('identity')}>Back</Button>
            <Button size="sm" onClick={() => { fetchStatus(); setStep('ready') }}>
              {hermesStatus?.gatewayRunning ? 'Continue' : 'Skip for now'}
            </Button>
          </div>
        </div>
      )}

      {step === 'ready' && (
        <div className="space-y-4">
          <div className="p-5 rounded-lg border border-green-500/30 bg-green-500/5 text-center space-y-3">
            <div className="text-3xl">+</div>
            <p className="text-sm font-semibold text-green-400">Hermes setup summary</p>
            <p className="text-xs text-muted-foreground">
              {providerSaved ? 'Provider settings applied.' : 'Provider setup skipped.'} Access has not been tested.
              {hermesStatus?.cronJobCount > 0 && ` ${hermesStatus.cronJobCount} cron jobs detected.`}
            </p>
          </div>

          <div className="p-3 rounded-lg border border-border/20 bg-secondary/10 text-xs space-y-3">
            <p className="font-medium text-foreground/80">Quick commands:</p>
            <CopyableCommand command="hermes status" label="Check status" runnable />
            <CopyableCommand command="hermes doctor" label="Diagnose" runnable />
            <CopyableCommand command="hermes version" label="Version" runnable />
          </div>

          <div className="flex justify-end">
            <Button size="sm" onClick={onComplete}>Done</Button>
          </div>
        </div>
      )}

    </div>
  )
}

function CopyableCommand({ command, label, runnable = false, onOutput }: {
  command: string
  label: string
  runnable?: boolean
  onOutput?: (output: string) => void
}) {
  const [copied, setCopied] = useState(false)
  const [running, setRunning] = useState(false)
  const [output, setOutput] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const outputRef = useRef<HTMLDivElement | null>(null)
  const outputStickToBottomRef = useRef(true)
  const [showOutputJump, setShowOutputJump] = useState(false)

  const syncOutputScrollState = useCallback(() => {
    const el = outputRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distanceFromBottom < 12
    outputStickToBottomRef.current = atBottom
    setShowOutputJump(!atBottom)
  }, [])

  useEffect(() => {
    const el = outputRef.current
    if (!el || !output) return
    if (outputStickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
      setShowOutputJump(false)
      return
    }
    syncOutputScrollState()
  }, [output, syncOutputScrollState])

  const handleRun = async () => {
    setRunning(true)
    setOutput(null)
    setError(null)
    outputStickToBottomRef.current = true
    setShowOutputJump(false)
    try {
      // The route returns HTTP 200 with { success } for both command success
      // and command failure, and 400 with { error } for validation — all
      // returned as parsed JSON by apiFetch (which only throws on
      // 401/403/404/5xx). The original `res.ok && data.success` check thus
      // reduces to `data.success` on the parsed body.
      const data = await apiFetch<{ success?: boolean; output?: string; error?: string }>('/api/hermes', {
        method: 'POST',
        body: JSON.stringify({ action: 'run-command', command }),
      })
      if (data.success) {
        setOutput(data.output || 'Done')
        onOutput?.(data.output || '')
      } else {
        setError(data.error || 'Command failed')
        if (data.output) setOutput(data.output)
      }
    } catch (err) {
      // 401/403/404/5xx (apiFetch throws). The original would have read the
      // body and surfaced data.error; mirror that from the ApiError payload.
      if (err instanceof ApiError) {
        const payload = err.payload
        const bodyError =
          typeof payload === 'object' && payload !== null && 'error' in payload &&
          typeof (payload as { error: unknown }).error === 'string'
            ? (payload as { error: string }).error
            : null
        setError(bodyError || 'Command failed')
      } else {
        setError(err instanceof Error ? err.message : 'Failed to run command')
      }
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-auto flex-wrap bg-black/20 rounded px-2.5 py-1.5 font-mono text-[11px] flex items-center justify-between gap-2">
          <div>
            <span className="text-muted-foreground/50">$ </span>
            <span className="text-foreground/80">{command}</span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {runnable && (
              <button
                type="button"
                onClick={handleRun}
                disabled={running}
                className="text-[10px] px-1.5 py-0.5 rounded bg-primary/20 text-primary hover:bg-primary/30 transition-colors disabled:opacity-50"
              >
                {running ? 'Running...' : 'Run'}
              </button>
            )}
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(command)
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              }}
              className="text-[10px] px-1.5 py-0.5 rounded bg-secondary/50 text-muted-foreground hover:text-foreground transition-colors"
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
        <span className="text-[10px] text-muted-foreground">{label}</span>
      </div>
      {output && (
        <div className="relative">
          <div
            ref={outputRef}
            onScroll={syncOutputScrollState}
            className="max-h-16 overflow-y-auto rounded border border-border/20 bg-black/30 px-2 py-1.5 ml-0"
            aria-label={`${label} command output`}
          >
            <pre className="font-mono text-[10px] text-muted-foreground/70 whitespace-pre-wrap break-all">{output}</pre>
          </div>
          {showOutputJump && (
            <button
              type="button"
              onClick={() => {
                if (!outputRef.current) return
                outputRef.current.scrollTop = outputRef.current.scrollHeight
                outputStickToBottomRef.current = true
                setShowOutputJump(false)
              }}
              className="absolute bottom-1.5 right-1.5 rounded border border-primary/30 bg-background/90 px-2 py-0.5 text-[10px] text-primary hover:bg-background"
            >
              Jump to latest
            </button>
          )}
        </div>
      )}
      {error && <p className="text-[10px] text-red-400 ml-0">{error}</p>}
    </div>
  )
}

// ─── Claude Code Setup ──────────────────────────────────────────────────

function ClaudeSetup({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  const [step, setStep] = useState<'check' | 'auth' | 'done'>('check')
  const [checking, setChecking] = useState(false)
  const [verified, setVerified] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const checkAuth = useCallback(async () => {
    setChecking(true)
    setError(null)
    try {
      const data = await apiFetch<{ runtimes?: Array<{ id: string; version: string; evidence?: { configured: boolean | null; authenticated: boolean | null } }> }>('/api/agent-runtimes')
      const claude = (data.runtimes || []).find((r) => r.id === 'claude')
      if (!claude) throw new Error()
      setVersion(claude.version)
      const evidence = claude.evidence
      setVerified(evidence?.authenticated === true)
      setStep(evidence?.authenticated || (evidence?.configured && evidence.authenticated !== false) ? 'done' : 'auth')
    } catch {
      setError('Runtime status unavailable. Check your access and retry.')
      setStep('auth')
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => { checkAuth() }, [checkAuth])

  return (
    <div className="p-3 sm:p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-lg font-semibold">Set Up Claude Code</h3>
          <p className="text-xs text-muted-foreground mt-0.5">Authenticate the Anthropic CLI agent</p>
        </div>
        <button type="button" aria-label="Close setup" onClick={onClose} className="text-muted-foreground hover:text-foreground">
          <svg className="w-5 h-5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>

      {/* Step indicators */}
      <div className="flex flex-wrap items-center gap-2 mb-6">
        {(['check', 'auth', 'done'] as const).map((s, i) => {
          const labels = ['Check', 'Sign in', 'Result']
          const currentIdx = (['check', 'auth', 'done'] as const).indexOf(step)
          return (
            <div key={s} className="flex items-center gap-2">
              <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
                step === s ? 'bg-primary text-primary-foreground' :
                currentIdx > i ? 'bg-green-500/20 text-green-400' :
                'bg-secondary text-muted-foreground'
              }`}>
                {currentIdx > i ? (
                  <svg className="w-3 h-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M3 8.5l3.5 3.5 6.5-8" /></svg>
                ) : i + 1}
              </div>
              <span className={`text-[10px] ${step === s ? 'text-foreground' : 'text-muted-foreground/40'}`}>{labels[i]}</span>
              {i < 2 && <div className={`w-4 h-px ${currentIdx > i ? 'bg-green-500/40' : 'bg-border/20'}`} />}
            </div>
          )
        })}
      </div>

      {step === 'check' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-border/30 bg-secondary/20">
            <p className="text-sm font-medium">Checking configuration...</p>
            <p className="text-xs text-muted-foreground mt-1">Checking Claude Code login status.</p>
          </div>
          {checking && <div className="flex items-center gap-2 text-xs text-muted-foreground"><div className="w-3 h-3 rounded-full border-2 border-primary/20 border-t-primary animate-spin" /> Checking...</div>}
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
      )}

      {step === 'auth' && (
        <div className="space-y-4">
          {error && <p role="alert">{error}</p>}
          <div className="p-4 rounded-lg border border-amber-500/20 bg-amber-500/5 space-y-3">
            <p className="text-sm font-medium text-amber-400">Login unconfirmed</p>
            <p className="text-xs text-muted-foreground">
              Claude Code {version ? `(v${version})` : ''} has no confirmed login.
            </p>
            <div className="p-3 rounded bg-black/20 border border-border/20">
              <p className="text-xs text-muted-foreground mb-1.5">Run this command in your terminal:</p>
              <code className="block font-mono text-sm text-foreground select-all">claude login</code>
            </div>
            <p className="text-xs text-muted-foreground">
              This opens a browser for OAuth login with your Anthropic account, or you can set <code className="text-[11px] bg-black/20 px-1 rounded">ANTHROPIC_API_KEY</code> in your environment.
            </p>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>Skip</Button>
            <Button size="sm" onClick={checkAuth} disabled={checking}>
              {checking ? 'Checking...' : 'Check login'}
            </Button>
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-green-500/30 bg-green-500/5 text-center space-y-2">
            <div className="text-2xl">+</div>
            <p className="text-sm font-medium text-green-400">Claude Code configuration detected</p>
            <p className="text-xs text-muted-foreground">{verified ? 'CLI login confirmed. Provider access has not been tested.' : 'Login and provider access have not been verified.'}</p>
            {version && <p className="text-2xs text-muted-foreground/60">v{version}</p>}
          </div>
          <div className="flex justify-end">
            <Button size="sm" onClick={onComplete}>Done</Button>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Codex CLI Setup ────────────────────────────────────────────────────

function CodexSetup({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  const [step, setStep] = useState<'check' | 'auth' | 'done'>('check')
  const [checking, setChecking] = useState(false)
  const [verified, setVerified] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const checkAuth = useCallback(async () => {
    setChecking(true)
    setError(null)
    try {
      const data = await apiFetch<{ runtimes?: Array<{ id: string; version: string; evidence?: { configured: boolean | null; authenticated: boolean | null } }> }>('/api/agent-runtimes')
      const codex = (data.runtimes || []).find((r) => r.id === 'codex')
      if (!codex) throw new Error()
      setVersion(codex.version)
      const evidence = codex.evidence
      setVerified(evidence?.authenticated === true)
      setStep(evidence?.authenticated || (evidence?.configured && evidence.authenticated !== false) ? 'done' : 'auth')
    } catch {
      setError('Runtime status unavailable. Check your access and retry.')
      setStep('auth')
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => { checkAuth() }, [checkAuth])

  return (
    <div className="p-3 sm:p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-lg font-semibold">Set Up Codex CLI</h3>
          <p className="text-xs text-muted-foreground mt-0.5">Authenticate the OpenAI CLI agent</p>
        </div>
        <button type="button" aria-label="Close setup" onClick={onClose} className="text-muted-foreground hover:text-foreground">
          <svg className="w-5 h-5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>

      {/* Step indicators */}
      <div className="flex flex-wrap items-center gap-2 mb-6">
        {(['check', 'auth', 'done'] as const).map((s, i) => {
          const labels = ['Check', 'Sign in', 'Result']
          const currentIdx = (['check', 'auth', 'done'] as const).indexOf(step)
          return (
            <div key={s} className="flex items-center gap-2">
              <div className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold ${
                step === s ? 'bg-primary text-primary-foreground' :
                currentIdx > i ? 'bg-green-500/20 text-green-400' :
                'bg-secondary text-muted-foreground'
              }`}>
                {currentIdx > i ? (
                  <svg className="w-3 h-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M3 8.5l3.5 3.5 6.5-8" /></svg>
                ) : i + 1}
              </div>
              <span className={`text-[10px] ${step === s ? 'text-foreground' : 'text-muted-foreground/40'}`}>{labels[i]}</span>
              {i < 2 && <div className={`w-4 h-px ${currentIdx > i ? 'bg-green-500/40' : 'bg-border/20'}`} />}
            </div>
          )
        })}
      </div>

      {step === 'check' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-border/30 bg-secondary/20">
            <p className="text-sm font-medium">Checking configuration...</p>
            <p className="text-xs text-muted-foreground mt-1">Looking for local Codex configuration.</p>
          </div>
          {checking && <div className="flex items-center gap-2 text-xs text-muted-foreground"><div className="w-3 h-3 rounded-full border-2 border-primary/20 border-t-primary animate-spin" /> Checking...</div>}
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
      )}

      {step === 'auth' && (
        <div className="space-y-4">
          {error && <p role="alert">{error}</p>}
          <div className="p-4 rounded-lg border border-amber-500/20 bg-amber-500/5 space-y-3">
            <p className="text-sm font-medium text-amber-400">Login unconfirmed</p>
            <p className="text-xs text-muted-foreground">
              Codex CLI {version ? `(v${version})` : ''} has no confirmed login.
            </p>
            <div className="p-3 rounded bg-black/20 border border-border/20">
              <p className="text-xs text-muted-foreground mb-1.5">Run this command in your terminal:</p>
              <code className="block font-mono text-sm text-foreground select-all">codex login</code>
            </div>
            <p className="text-xs text-muted-foreground">
              This authenticates with your OpenAI account, or you can set <code className="text-[11px] bg-black/20 px-1 rounded">OPENAI_API_KEY</code> in your environment.
            </p>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>Skip</Button>
            <Button size="sm" onClick={checkAuth} disabled={checking}>
              {checking ? 'Checking...' : 'Check configuration'}
            </Button>
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className="space-y-4">
          <div className="p-4 rounded-lg border border-green-500/30 bg-green-500/5 text-center space-y-2">
            <div className="text-2xl">+</div>
            <p className="text-sm font-medium text-green-400">Codex CLI configuration detected</p>
            <p className="text-xs text-muted-foreground">{verified ? 'CLI login confirmed. Provider access has not been tested.' : 'Login and provider access have not been verified.'}</p>
            {version && <p className="text-2xs text-muted-foreground/60">v{version}</p>}
          </div>
          <div className="flex justify-end">
            <Button size="sm" onClick={onComplete}>Done</Button>
          </div>
        </div>
      )}
    </div>
  )
}

function StatusCard({ label, ok, value, subtitle }: { label: string; ok?: boolean; value?: number; subtitle?: string }) {
  return (
    <div className={`p-2.5 rounded-lg border text-xs ${
      ok ? 'border-green-500/20 bg-green-500/5' : 'border-border/20 bg-secondary/10'
    }`}>
      <div className="flex items-center justify-between">
        <span className="text-muted-foreground">{label}</span>
        {value !== undefined ? (
          <span className="font-mono text-foreground">{value}</span>
        ) : (
          <span className={ok ? 'text-green-400' : 'text-muted-foreground/40'}>
            {ok ? '+' : '-'}
          </span>
        )}
      </div>
      {subtitle && <p className="text-[10px] text-muted-foreground/40 mt-0.5">{subtitle}</p>}
    </div>
  )
}
