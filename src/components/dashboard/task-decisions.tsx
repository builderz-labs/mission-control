'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-client'

type BoardTask = {
  id: number
  workspace_id: number
  project_id: number | null
  project_name?: string | null
  title: string
  status: string
  assigned_to?: string | null
  updated_at?: number | null
}

type Page = { tasks: BoardTask[]; total: number }
type Scope = { user: object; workspace: number; project?: number; identity: string }

// Retain only the clicked ID for this signed-in user, never the task payload.
const returnTargets = new WeakMap<object, { identity: string; id: number }>()

function timestamp(task: BoardTask, now: number) {
  const ms = Number(task.updated_at) * 1000
  return ms > 0 && ms <= now ? ms : Infinity
}

function age(task: BoardTask, now: number) {
  const minutes = Math.floor((now - timestamp(task, now)) / 60000)
  if (!Number.isFinite(minutes)) return 'Update time unknown'
  if (minutes < 1) return 'Updated just now'
  if (minutes < 60) return `Updated ${minutes}m ago`
  if (minutes < 1440) return `Updated ${Math.floor(minutes / 60)}h ago`
  return `Updated ${Math.floor(minutes / 1440)}d ago`
}

export function TaskDecisions({ user, workspace, project, identity }: Scope) {
  const [page, setPage] = useState<(Page & { readAt: number }) | null>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [attempt, setAttempt] = useState(0)
  const [now, setNow] = useState(Date.now)
  const [previous] = useState(() => returnTargets.get(user))
  const section = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!attempt) return
    const controller = new AbortController()
    const { signal } = controller
    // Match the board's first page. Its taskId lookup cannot open later pages.
    const url = project === undefined ? '/api/tasks' : `/api/tasks?project_id=${project}`
    const timeout = setTimeout(() => {
      controller.abort()
      setState('error')
    }, 15000)
    apiFetch<Page>(url, { signal, cache: 'no-store' }).then(result => {
      if (signal.aborted) return
      if (!Array.isArray(result.tasks) || !Number.isSafeInteger(result.total) ||
        result.total < result.tasks.length || result.tasks.some(task =>
          task.workspace_id !== workspace || (project !== undefined && task.project_id !== project) ||
          !Number.isSafeInteger(task.id) || task.id <= 0 || typeof task.title !== 'string' ||
          typeof task.status !== 'string' ||
          (task.assigned_to != null && typeof task.assigned_to !== 'string') ||
          (task.project_name != null && typeof task.project_name !== 'string') ||
          (task.project_id != null && !Number.isSafeInteger(task.project_id))
        )) throw new Error('Invalid board page')
      const readAt = Date.now()
      setPage({ ...result, readAt })
      setNow(readAt)
      setState('ready')
    }).catch(() => {
      if (!signal.aborted) setState('error')
    }).finally(() => clearTimeout(timeout))
    return () => {
      clearTimeout(timeout)
      controller.abort()
    }
  }, [workspace, project, attempt])

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(tick)
  }, [])

  const holds = page?.tasks.filter(task => task.status === 'awaiting_owner') ?? []
  const reviews = page?.tasks.filter(task => task.status === 'review' || task.status === 'quality_review') ?? []
  // No hold-start timestamp is exposed. Never infer a decision from free text or presence.
  const oldest = (a: BoardTask, b: BoardTask) => timestamp(a, now) - timestamp(b, now) || a.id - b.id
  const rows = [...holds.sort(oldest), ...reviews.sort(oldest)]

  useEffect(() => {
    returnTargets.delete(user)
    if (previous?.identity === identity) section.current?.querySelector<HTMLElement>('[data-task]')?.focus()
  }, [identity, previous, user])

  const stale = page && (state === 'error' || now - page.readAt >= 60000)
  return (
    <section ref={section} aria-label="Task decisions" tabIndex={-1}
      className="min-w-0 rounded-xl border border-border bg-card p-3 sm:p-4 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <div>
          <h2 className="text-base font-semibold">Task decisions</h2>
          <p className="text-sm">Workspace #{workspace} · {project === undefined ? 'All projects' : `Project #${project}`}</p>
        </div>
        <button type="button" disabled={state === 'loading'} onClick={() => {
          setState('loading')
          setAttempt(n => n + 1)
        }} className="min-h-11 px-2 text-sm underline focus-visible:outline-2">
          {state === 'idle' ? 'Load board tasks' : state === 'error' ? 'Retry' : 'Refresh'}
        </button>
      </div>
      <p className="text-sm">Loading board tasks can update the status of completed runs.</p>
      {!page && previous?.identity === identity && (
        <Link data-task={previous.id} className="inline-flex min-h-11 items-center underline"
          href={`/tasks?taskId=${previous.id}`} prefetch={false}
          onNavigate={() => returnTargets.set(user, previous)}>
          Reopen task #{previous.id} in Tasks · Status unknown
        </Link>
      )}
      <p role="status" className="text-sm tabular-nums">
        {state === 'loading' && 'Reading tasks… '}
        {state === 'error' && 'Task updates unavailable. '}
        {stale && 'Stale data. '}
        {page && <>Last read {new Date(page.readAt).toLocaleTimeString()} · {page.tasks.length} of {page.total} tasks</>}
      </p>
      {page && <>
        {page.total > page.tasks.length && <p className="text-sm">Only the newest board page is shown.</p>}
        {rows.length === 0
          ? <p className="mt-2 text-sm">No explicit owner holds or reviews on this page.</p>
          : <p className="mt-2 text-sm font-medium">{holds.length} awaiting owner · {reviews.length} in review · Oldest updates first in each group</p>}
        {holds.length > 0 && <p className="text-sm">Owner name and time on hold are unknown.</p>}
        {rows.map(task => (
          <Link key={task.id} data-task={task.id}
            href={`/tasks?taskId=${task.id}`} prefetch={false}
            onNavigate={() => { returnTargets.set(user, { identity, id: task.id }) }}
            className="mt-2 flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md bg-secondary/40 p-3 text-sm hover:bg-secondary focus-visible:outline-2">
            <span className="min-w-0 flex-1 basis-64">
              <span className="block font-semibold">{task.title} #{task.id}</span>
              <span className="block">{task.project_name || 'Project unknown'} {task.project_id && `#${task.project_id}`} · {task.status === 'awaiting_owner' ? 'Awaiting owner' : task.status === 'review' ? 'Review' : 'Quality review'}</span>
              <span className="block">Assignee {task.assigned_to || 'unknown'} · {age(task, now)}</span>
            </span>
            <span className="underline">Open in Tasks</span>
          </Link>
        ))}
      </>}
    </section>
  )
}
