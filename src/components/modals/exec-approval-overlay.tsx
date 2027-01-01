'use client'

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useMissionControl, type ExecApprovalRequest } from '@/store'
import { ExecApprovalActions, useApprovalClock } from '@/components/exec-approval-actions'
import { useFocusTrap } from '@/lib/use-focus-trap'

const RISK_BORDER: Record<ExecApprovalRequest['risk'], string> = {
  low: 'border-l-green-500',
  medium: 'border-l-yellow-500',
  high: 'border-l-orange-500',
  critical: 'border-l-red-500',
}

const RISK_BADGE: Record<ExecApprovalRequest['risk'], string> = {
  low: 'bg-success/20 text-foreground',
  medium: 'bg-warning/15 text-foreground',
  high: 'bg-warning/30 text-foreground',
  critical: 'bg-destructive/20 text-foreground',
}

function formatRemaining(ms: number): string {
  const remaining = Math.max(0, ms)
  const totalSeconds = Math.floor(remaining / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h`
}

function MetaRow({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null
  return (
    <div className="flex flex-wrap gap-x-2 justify-between text-xs py-0.5">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono text-foreground">{value}</span>
    </div>
  )
}

export function ExecApprovalOverlay() {
  const approvals = useApprovalClock()
  const [selected, setSelected] = useState<string>()
  const pending = approvals.filter(a => a.status === 'pending' && !a.dismissed)
  const active = approvals.find(a => a.id === selected && !a.dismissed) ?? pending[0]
  useEffect(() => setSelected(active?.id), [active?.id])
  if (!active) return null
  return <ApprovalDialog key={active.id} active={active} count={pending.length} />
}

function ApprovalDialog({ active, count }: { active: ExecApprovalRequest; count: number }) {
  const close = () => useMissionControl.getState().updateExecApproval(active.id, { dismissed: true })
  const ref = useFocusTrap(close)
  useEffect(() => {
    if (active.attempt || active.status !== 'pending') ref.current?.querySelector<HTMLElement>('[role="status"]')?.focus()
  }, [active.attempt, active.status, ref])
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!active.expiresAt || active.status !== 'pending') return
    const interval = setInterval(() => setTick(t => t + 1), 1000)
    return () => clearInterval(interval)
  }, [active.expiresAt, active.status])

  const remainingMs = active.status === 'pending' && active.expiresAt ? active.expiresAt - Date.now() : null
  const remainingText = remainingMs !== null
    ? (remainingMs > 0 ? `expires in ${formatRemaining(remainingMs)}` : 'expired')
    : null

  return (
    <div
      className="fixed inset-0 z-50 flex flex-wrap items-center justify-center bg-black/60 backdrop-blur-xs"
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label="Execution approval"
    >
      <div className={`w-[min(540px,95vw)] max-h-[95dvh] overflow-auto [overflow-wrap:anywhere] bg-card border border-border rounded-lg p-5 shadow-2xl border-l-4 ${RISK_BORDER[active.risk]}`}>
        <Button size="sm" variant="outline" className="mb-2 min-h-11 h-auto max-w-full whitespace-normal text-foreground" onClick={close}>Close</Button>
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between mb-3">
          <div>
            <div className="text-sm font-semibold text-foreground">Execution approval</div>
            {remainingText && (
              <div className="text-xs text-muted-foreground mt-0.5">{remainingText}</div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex flex-wrap items-center rounded-full px-2 py-0.5 text-xs font-medium ${RISK_BADGE[active.risk]}`}>
              {active.risk}
            </span>
            {count > 1 && (
              <span className="text-xs font-medium text-muted-foreground bg-secondary rounded-full px-2 py-0.5">
                {count} pending
              </span>
            )}
          </div>
        </div>

        {/* Command */}
        {active.command && (
          <pre className="bg-secondary rounded p-3 text-xs font-mono whitespace-pre-wrap overflow-auto max-h-24 text-foreground mb-3 border border-border">
            <code>$ {active.command}</code>
          </pre>
        )}

        {/* Tool args (if no command) */}
        {!active.command && active.toolArgs && Object.keys(active.toolArgs).length > 0 && (
          <pre className="bg-secondary rounded p-3 text-xs font-mono whitespace-pre-wrap overflow-auto max-h-32 text-foreground mb-3">
            {JSON.stringify(active.toolArgs, null, 2)}
          </pre>
        )}

        {/* Metadata */}
        <div className="mb-3">
          <MetaRow label="Agent" value={active.agentName} />
          <MetaRow label="Session" value={active.sessionId} />
          <MetaRow label="Tool" value={active.toolName} />
          <MetaRow label="CWD" value={active.cwd} />
          <MetaRow label="Host" value={active.host} />
          <MetaRow label="Resolved" value={active.resolvedPath} />
        </div>

        <ExecApprovalActions approval={active} />
      </div>
    </div>
  )
}
