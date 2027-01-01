'use client'

import { useEffect, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { useMissionControl, type ExecApprovalRequest } from '@/store'
import { useWebSocket } from '@/lib/websocket'
import { expireApproval, submitApproval } from '@/lib/exec-approval-decision'

export function useApprovalClock() {
  const approvals = useMissionControl(s => s.execApprovals)
  useEffect(() => {
    const deadlines = approvals.flatMap(a => a.status === 'pending'
      ? [a.expiresAt, a.attempt?.deadline].filter((n): n is number => n != null)
      : [])
    if (!deadlines.length) return
    const timer = setTimeout(() => approvals.forEach(expireApproval),
      Math.min(2147483647, Math.max(0, Math.min(...deadlines) - Date.now())))
    return () => clearTimeout(timer)
  }, [approvals])
  return approvals
}

export function ExecApprovalActions({ approval }: { approval: ExecApprovalRequest }) {
  const t = useTranslations('execApproval')
  const { sendMessage } = useWebSocket()
  const { status, attempt, receipt } = approval
  const statusRef = useRef<HTMLDivElement>(null)
  const labels = { 'allow-once': t('allowOnce'), 'allow-always': t('alwaysAllow'), deny: t('deny') }
  return (
    <div className="flex flex-col gap-2 text-xs text-foreground [overflow-wrap:anywhere]">
      <div ref={statusRef} tabIndex={attempt || status !== 'pending' ? 0 : -1} role="status" aria-atomic="true">
        {receipt && (
          <>
            {attempt && attempt.decision !== receipt.decision && <strong>The gateway recorded a different decision. </strong>}
            <span>Gateway decision · {labels[receipt.decision]}</span>
            {receipt.actor && <> by <bdi>{receipt.actor}</bdi></>}
            {receipt.time != null && <> · <time dateTime={new Date(receipt.time).toISOString()}>{new Date(receipt.time).toLocaleString()}</time></>}
            {(!receipt.actor || receipt.time == null) && <p>The gateway omitted {receipt.actor ? 'the time' : receipt.time == null ? 'the reviewer and time' : 'the reviewer'}.</p>}
          </>
        )}
        {status === 'expired' && t('statusExpired')}
        {status === 'stale' && 'Stale request. Wait for a new request from the gateway.'}
        {status === 'conflict' && 'Request or decision conflict. Check the gateway record before proceeding.'}
        {status === 'unavailable' && 'Decision not sent. Use a secure browser connection that supports Web Locks.'}
        {status === 'unknown' && 'Decision unknown. No reliable receipt arrived. Check the gateway record and do not resend.'}
        {status === 'pending' && attempt && 'Waiting for the gateway to confirm the decision…'}
      </div>
      {(attempt || status !== 'pending') && <p className="font-mono">Request {approval.id}</p>}
      {status === 'pending' && !attempt && (
        <div className="flex flex-wrap gap-2">
          {(['allow-once', 'allow-always', 'deny'] as const).map(decision => (
            <Button key={decision} size="sm" variant="outline"
              className={`h-auto min-h-11 max-w-full whitespace-normal py-2 text-foreground ${decision === 'deny' ? 'bg-red-800 text-white hover:bg-red-900 hover:text-white' : decision === 'allow-once' ? 'bg-green-800 text-white hover:bg-green-900 hover:text-white' : ''}`}
              onClick={() => {
                statusRef.current?.focus()
                submitApproval(approval, decision, sendMessage)
              }}>
              {labels[decision]}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}
