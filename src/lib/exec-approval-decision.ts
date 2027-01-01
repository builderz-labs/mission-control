import { useMissionControl, type ExecApprovalRequest } from '@/store'

export type ExecDecision = 'allow-once' | 'allow-always' | 'deny'
type Approval = ExecApprovalRequest
const store = useMissionControl.getState
const lookup = (id: string) => store().execApprovals.find(a => a.id === id)
const marker = (id: string) => `mc:exec-attempt:${id}`

// A delivery attempt is not a receipt. Keep the guard across remounts, history
// eviction, tabs and reloads. Store no command, actor or gateway credentials.
export function attempted(id: string) {
  try {
    return localStorage.getItem(marker(id)) !== null
  } catch {
    return true
  }
}

export function expireApproval(a: Approval) {
  if (a.status !== 'pending' || lookup(a.id) !== a) return
  if (a.expiresAt != null && a.expiresAt <= Date.now()) {
    store().updateExecApproval(a.id, { status: a.attempt ? 'unknown' : 'expired' })
  } else if (a.attempt && Date.now() >= a.attempt.deadline) {
    store().updateExecApproval(a.id, { status: 'unknown' })
  }
}

let sequence = 0

export function submitApproval(a: Approval, decision: ExecDecision, send: (frame: object) => boolean) {
  expireApproval(a)
  if (lookup(a.id) !== a || a.status !== 'pending' || a.attempt) return
  const attempt = { decision, rpc: `ea-${++sequence}`, deadline: Date.now() + 10000 }
  store().updateExecApproval(a.id, { attempt })
  const unknown = () => {
    const current = lookup(a.id)
    if (current?.attempt === attempt && current.status === 'pending') {
      store().updateExecApproval(a.id, { status: 'unknown' })
    }
  }

  // Serialize the check and claim across same-origin tabs. Never replay a
  // write if the transport fails or a competing tab already claimed it.
  if (!navigator.locks) {
    store().updateExecApproval(a.id, { status: 'unavailable' })
    return
  }
  void navigator.locks.request(marker(a.id), () => {
    const current = lookup(a.id)
    if (!current || current.attempt !== attempt || current.status !== 'pending') return
    if (current.expiresAt != null && current.expiresAt <= Date.now()) {
      store().updateExecApproval(a.id, { status: 'expired', attempt: undefined })
      return
    }
    if (attempted(a.id) || Date.now() >= attempt.deadline) return unknown()
    localStorage.setItem(marker(a.id), '1')
    try {
      if (!send({ type: 'req', method: 'exec.approval.resolve', id: attempt.rpc, params: { id: a.id, decision } })) unknown()
    } catch {
      unknown()
    }
  }).catch(unknown)
}

export function disconnectApprovals() {
  for (const a of store().execApprovals) {
    if (a.status === 'pending') store().updateExecApproval(a.id, { status: a.attempt ? 'unknown' : 'stale' })
  }
}

export function rejectApproval(rpc: string, code?: string) {
  const a = store().execApprovals.find(item => item.attempt?.rpc === rpc)
  if (!a || a.receipt || a.status === 'conflict') return
  const status = code === 'EXPIRED' ? 'expired' : code === 'CONFLICT' || code === 'ALREADY_RESOLVED' ? 'conflict' : 'unknown'
  store().updateExecApproval(a.id, { status })
}

export function receiveResolution(source: number, event: Record<string, unknown> | null) {
  if (!event || typeof event.id !== 'string') return
  const a = lookup(event.id)
  if (!a || a.source !== source || a.status === 'conflict' || a.status === 'stale') return

  const { decision, resolvedBy, ts, resolvedAtMs } = event
  if (decision !== 'allow-once' && decision !== 'allow-always' && decision !== 'deny') {
    if (!a.receipt) store().updateExecApproval(a.id, { status: decision === 'expired' ? 'expired' : 'unknown' })
    return
  }
  const actor = typeof resolvedBy === 'string' ? resolvedBy.trim() || undefined : undefined
  const timestamp = resolvedAtMs ?? ts
  const time = typeof timestamp === 'number' && Number.isFinite(new Date(timestamp).getTime()) ? timestamp : undefined
  if (time !== undefined && time < a.createdAt && a.gatewayCreatedAt) {
    if (!a.receipt) store().updateExecApproval(a.id, { status: 'stale' })
    return
  }
  if (a.receipt) {
    if (a.receipt.decision !== decision || (actor && a.receipt.actor && actor !== a.receipt.actor)) {
      store().updateExecApproval(a.id, { status: 'conflict', receipt: undefined })
    } else if ((!a.receipt.actor && actor) || (a.receipt.time == null && time != null)) {
      store().updateExecApproval(a.id, {
        receipt: { decision, actor: a.receipt.actor ?? actor, time: a.receipt.time ?? time },
      })
    }
    return
  }
  store().updateExecApproval(a.id, {
    status: decision === 'deny' ? 'denied' : 'approved',
    receipt: { decision, actor, time },
  })
}
