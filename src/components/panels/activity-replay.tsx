'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { Replay, ReplayEntry, ReplayKind } from '@/lib/activity-replay'

const control = 'inline-flex min-h-11 items-center justify-center px-2 text-sm underline underline-offset-4 focus-visible:outline-2'
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })

export function replayQuery(params: URLSearchParams) {
  const values = [...params.getAll('task'), ...params.getAll('mission')]
  if (!values.length) return null
  if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0]) || !Number.isSafeInteger(Number(values[0]))) {
    return 'invalid'
  }
  return `${params.has('task') ? 'task' : 'mission'}=${values[0]}`
}

export function navigateReplay(kind?: ReplayKind, id?: number) {
  const url = new URL(window.location.href)
  url.searchParams.delete('task')
  url.searchParams.delete('mission')
  if (kind && id) url.searchParams.set(kind, String(id))
  if (kind) window.history.pushState(null, '', url)
  else window.history.replaceState(null, '', url)
}

function Receipt({ entry, mission }: { entry: ReplayEntry; mission: boolean }) {
  return (
    <li className="py-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <strong className="font-semibold">{entry.decision}</strong>
        {entry.at === null ? 'Time unknown' : (
          <time className="text-xs tabular-nums" dateTime={new Date(entry.at).toISOString()}>
            {time.format(entry.at)}
          </time>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3">
        {mission && entry.taskId && (
          <button className={control} onClick={() => navigateReplay('task', entry.taskId!)}>
            Task #{entry.taskId}
          </button>
        )}
        <span>{entry.actor || 'Actor unknown'}</span>
        <span className="text-xs">{entry.source} #{entry.id}</span>
      </div>
      {entry.changes.map((change) => <p key={change}>{change}</p>)}
      <div className="mt-1 flex flex-wrap gap-x-4 text-xs">
        <span>{entry.route ? `Route · ${entry.route}` : 'Route unknown'}</span>
        <span>{entry.costUsd === null ? 'Cost unknown' : `USD ${entry.costUsd}`}</span>
      </div>
      {entry.uncertainty && <p className="mt-1 text-xs">{entry.uncertainty}</p>}
    </li>
  )
}

export function ActivityReplay({ query }: { query: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [offset, setOffset] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [page, setPage] = useState<Replay>()
  const [failed, setFailed] = useState(false)

  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  useEffect(() => {
    if (query === 'invalid') return
    const controller = new AbortController()
    setFailed(false)
    setPage(undefined)
    apiFetch<Replay>(`/api/activities/replay?${query}&offset=${offset}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setPage(result) })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [query, offset, attempt])

  function changePage(next: number) {
    // Move focus before removing the old results, including the last-page controls.
    heading.current?.focus()
    setOffset(next)
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="replay-title"
      onCancel={(event) => { event.preventDefault(); navigateReplay() }}
      className="m-auto max-h-[92dvh] w-full max-w-3xl overflow-y-auto rounded-lg border border-border bg-background px-4 pb-4 text-foreground [overflow-wrap:anywhere] backdrop:bg-black/50"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2">
        <h2 ref={heading} tabIndex={-1} id="replay-title" className="text-lg font-semibold">Activity replay</h2>
        <button className={control} onClick={() => navigateReplay()}>Close</button>
      </div>
      {query === 'invalid' ? (
        <p role="alert" className="py-4">Choose one positive task or mission ID.</p>
      ) : failed ? (
        <div role="alert" className="py-4">
          Replay unavailable for this account or item.
          <button className={control} onClick={() => { heading.current?.focus(); setAttempt(attempt + 1) }}>Retry</button>
        </div>
      ) : !page ? (
        <p role="status" className="py-4">Loading history…</p>
      ) : (
        <>
          <h3 className="mt-4 font-semibold" aria-live="polite">
            {page.kind === 'task' ? 'Task' : 'Mission'} #{page.id} · {page.title}
          </h3>
          <p className="mt-1 text-xs">Read only · Oldest first · Times shown locally. Reported costs may overlap.</p>
          {page.kind === 'mission' && (
            <p className="mt-1 text-xs">Only dated task records during membership are included. Deleted tasks are omitted.</p>
          )}
          {page.holds.map((hold) => (
            <p key={hold.id} className="mt-2 border-l-2 border-current pl-2 text-sm">
              Current hold on task #{hold.id} · {hold.state === 'confirmed_late' ? 'Late confirmation' : 'Acceptance unconfirmed'} · Manual reconciliation required
            </p>
          ))}
          {!page.entries.length && <p className="py-4">No receipts recorded on this page.</p>}
          <ol className="mt-3 divide-y divide-border border-y border-border">
            {page.entries.map((entry) => (
              <Receipt key={`${entry.source}-${entry.id}`} entry={entry} mission={page.kind === 'mission'} />
            ))}
          </ol>
        </>
      )}
      {(offset > 0 || page?.hasMore) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button className={control} disabled={!offset} onClick={() => changePage(offset - 100)}>Earlier</button>
          <span className="text-sm">Page {offset / 100 + 1}</span>
          <button className={control} disabled={!page?.hasMore} onClick={() => changePage(offset + 100)}>Later</button>
        </div>
      )}
    </dialog>
  )
}
