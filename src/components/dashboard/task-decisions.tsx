'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import type { CurrentUser } from '@/store'
import type { DbStats } from './widget-primitives'
import { readInbox, type Inbox, type InboxRow } from './decision-inbox'

type Scope = {
  workspaceReadAt?: number
  workspaceTasks?: DbStats['tasks']
  user: CurrentUser
  workspace: number
  project?: number
  identity: string
}

// Store only local routes and identifiers, never titles, goals or messages.
type Target = Pick<InboxRow, 'href' | 'reference' | 'destination' | 'expires'> & { identity: string }
const returnTargets = new WeakMap<CurrentUser, Target>()

function age(row: Pick<InboxRow, 'timestamp' | 'expires'>, now: number) {
  const ms = Number(row.timestamp) * 1000
  if (!(ms > 0 && ms <= now)) return 'Update time unknown'
  const minutes = Math.floor((now - ms) / 60000)
  const elapsed = minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago`
    : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`
  return `${row.expires ? 'Requested' : 'Updated'} ${elapsed}`
}

export function TaskDecisions({ workspaceReadAt, workspaceTasks, user, workspace, project, identity }: Scope) {
  const operator = user.role === 'operator' || user.role === 'admin'
  const [inbox, setInbox] = useState<Inbox | null>(null)
  const [loading, setLoading] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [now, setNow] = useState(Date.now)
  const [previous] = useState(() => returnTargets.get(user))
  const loadButton = useRef<HTMLButtonElement>(null)
  const section = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!attempt) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15000)
    let active = true
    readInbox(workspace, project, operator, controller.signal).then(result => {
      if (!active) return
      setInbox(result)
      setNow(Date.now())
      setLoading(false)
    }).finally(() => clearTimeout(timeout))
    return () => {
      active = false
      clearTimeout(timeout)
      controller.abort()
    }
  }, [workspace, project, attempt, operator])

  const board = inbox?.board
  const approvals = inbox?.chat?.rows ?? []
  const pending = approvals.filter(row => row.expires && row.expires * 1000 > now)
  const rows = [...pending, ...(board?.rows ?? []), ...(inbox?.missions?.rows ?? [])]
  const stale = inbox && now - inbox.readAt >= 60000
  const partial = inbox && (!board || (operator && (!inbox.chat || !inbox.missions)))
  const counts = workspaceTasks?.byStatus
  const scope = project === undefined ? 'All projects' : `Project #${project}`
  const primary = 'rounded-md bg-primary px-3 py-2 font-semibold text-primary-foreground'
  const primaryTask = rows.length > 0 && !loading && !stale
  const target = !attempt && previous?.identity === identity ? previous : null
  const expiredTarget = target?.expires && target.expires * 1000 <= now
  const previousTask = expiredTarget ? null : target

  function checkExpiry() {
    const current = Date.now()
    const focused = document.activeElement
    if (section.current?.contains(focused) && Number(focused?.getAttribute('data-expires') ?? Infinity) * 1000 <= current) {
      loadButton.current?.focus()
    }
    setNow(current)
  }

  useEffect(() => {
    if (!inbox && !workspaceReadAt && !target?.expires) return
    const deadlines = [target?.expires, ...(inbox?.chat?.rows ?? []).map(row => row.expires)]
    const expiry = Math.min(...deadlines.map(t => Number(t) * 1000).filter(t => t > now))
    const tick = setInterval(checkExpiry, 15000)
    const deadline = Number.isFinite(expiry) ? setTimeout(checkExpiry, Math.max(0, expiry - Date.now())) : undefined
    document.addEventListener('visibilitychange', checkExpiry)
    return () => {
      clearInterval(tick)
      clearTimeout(deadline)
      document.removeEventListener('visibilitychange', checkExpiry)
    }
  }, [inbox, now, workspaceReadAt, target])

  useEffect(() => {
    returnTargets.delete(user)
    if (previous?.identity === identity) {
      const row = section.current?.querySelector<HTMLElement>('[data-decision]')
      const destination = row ?? loadButton.current
      destination?.focus()
    }
  }, [identity, previous, user])

  useEffect(() => {
    if (inbox && !loading && document.activeElement === loadButton.current) {
      section.current?.querySelector<HTMLElement>('[data-decision]')?.focus()
    }
  }, [inbox, loading])

  return (
    <section ref={section} aria-label="Decision inbox" tabIndex={-1}
      className="min-w-0 border-b border-border pb-4 text-sm [overflow-wrap:anywhere]">
      <h2 className="text-base font-semibold">Decision inbox · Workspace #{workspace}</h2>
      <div role="status" className="mt-2 tabular-nums">
        {loading && <p>Loading inbox…</p>}
        {(expiredTarget || pending.length < approvals.length) && <p>A handoff approval expired.</p>}
        {stale && <p>Stale data. Refresh before deciding.</p>}
        {inbox ? (
          <>
            {board ? (
              <>
                <p className="font-medium">{scope} · {board.total === 0 ? 'No tasks in this view.' : board.coverage}</p>
                {board.total > board.loaded && <p>Only the newest board page is shown.</p>}
                {board.total > 0 && (
                  <p>{board.holds} awaiting owner · {board.reviews} in review · {board.failed} failed · {board.running} in progress</p>
                )}
              </>
            ) : <p>{scope} · Task updates unavailable.</p>}
            {operator && !inbox.chat && <p>Chat approvals unavailable.</p>}
            {operator && !inbox.missions && <p>Mission actions unavailable.</p>}
            {operator && (inbox.chat || inbox.missions) && (
              <p>Workspace · {[
                inbox.chat && `${pending.length} pending ${pending.length === 1 ? 'handoff' : 'handoffs'}`,
                inbox.missions && `${inbox.missions.rows.length} mission ${inbox.missions.rows.length === 1 ? 'action' : 'actions'}`,
              ].filter(Boolean).join(' · ')}</p>
            )}
            {inbox.chat?.more && <p>Only the newest 100 handoffs shown.</p>}
            {rows.length === 0 && !partial && <p>No decisions in the loaded records.</p>}
            <p>Last read {new Date(inbox.readAt).toLocaleTimeString()}</p>
          </>
        ) : (
          <>
            {counts ? (
              <p>{counts.awaiting_owner ?? 0} awaiting owner · {(counts.review ?? 0) + (counts.quality_review ?? 0)} in review · {counts.failed ?? 0} failed · {counts.in_progress ?? 0} in progress</p>
            ) : <p>Workspace counts unavailable.</p>}
            {workspaceReadAt && <p>{now - workspaceReadAt >= 60000 && 'Stale counts · '}Last read {new Date(workspaceReadAt).toLocaleTimeString()}</p>}
            <p className="mt-2">{scope} · {loading ? 'Reading tasks' : 'Tasks not loaded'}</p>
          </>
        )}
      </div>
      {previousTask && (
        <Link data-decision={previousTask.reference} data-expires={previousTask.expires} className="inline-flex min-h-11 items-center underline"
          href={previousTask.href} prefetch={false} onNavigate={event => {
            if (previousTask.expires && previousTask.expires * 1000 <= Date.now()) {
              event.preventDefault()
              checkExpiry()
            } else returnTargets.set(user, previousTask)
          }}>
          Reopen {previousTask.reference} in {previousTask.destination} · Status unknown
        </Link>
      )}
      <div className="mt-2 divide-y divide-border">
        {rows.map(({ href, reference, destination, ...row }, index) => (
          <Link key={href} data-decision={reference} data-expires={row.expires} href={href} prefetch={false}
            onNavigate={event => {
              if (row.expires && row.expires * 1000 <= Date.now()) {
                event.preventDefault()
                checkExpiry()
                return
              }
              returnTargets.set(user, { identity, href, reference, destination, expires: row.expires })
            }}
            className="flex min-h-11 flex-wrap items-center justify-between gap-2 py-3 hover:bg-secondary focus-visible:outline-2">
            <span className="min-w-0 flex-1 basis-64">
              <span className="block font-semibold">{row.action} · {row.title}</span>
              <span className="block">{row.context} · {age(row, now)}</span>
              {row.expires && <span className="block">Expires {new Date(row.expires * 1000).toLocaleString()}</span>}
            </span>
            <span className={index === 0 && primaryTask ? primary : 'underline'}>Open in {destination}</span>
          </Link>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
        <button ref={loadButton} type="button" aria-disabled={loading} aria-describedby="board-read-notice"
          onClick={() => {
            if (loading) return
            setLoading(true)
            setAttempt(n => n + 1)
          }}
          className={`min-h-11 focus-visible:outline-2 ${primaryTask ? 'underline' : primary}`}>
          {loading ? 'Loading…' : !inbox ? 'Load inbox' : partial ? 'Retry' : 'Refresh'}
        </button>
        <p id="board-read-notice">Loading can update tasks for completed runs.</p>
      </div>
      <details>
        <summary className="min-h-11 cursor-pointer py-3">What’s included</summary>
        <p>Tasks · Newest 50 in {scope}. Open tasks tagged “clarification” appear here. Owner holds come first, sorted by oldest update. Hold start and owner name are unknown.</p>
        <p>{operator ? 'Workspace · Your newest 100 pending chat handoffs and actions from the 100 most recently updated draft, approved or paused missions, across all projects.' : 'Only task records are shown for viewers.'}</p>
        <p>Gateway approvals are separate. Opening an item does not approve or retry it.</p>
      </details>
    </section>
  )
}
