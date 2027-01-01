'use client'

import type { DashboardData } from '../widget-primitives'

export function TaskPipelineWidget({ data }: { data: DashboardData }) {
  const { dbStats, isSystemLoading } = data
  if (!dbStats) {
    return <p className="panel p-3 text-sm">{isSystemLoading ? 'Reading workspace tasks…' : 'Workspace task counts unavailable.'}</p>
  }

  const { total, byStatus } = dbStats.tasks
  const stages = [
    ['backlog', 'Backlog'],
    ['inbox', 'Inbox'],
    ['assigned', 'Assigned'],
    ['in_progress', 'In progress'],
    ['awaiting_owner', 'Awaiting owner'],
    ['review', 'Review'],
    ['quality_review', 'Quality review'],
    ['failed', 'Failed'],
    ['done', 'Done'],
  ]

  return (
    <details className="panel [overflow-wrap:anywhere]">
      <summary className="min-h-11 cursor-pointer p-3 text-sm font-semibold focus-visible:outline-2 focus-visible:-outline-offset-2">
        Workspace task pipeline · {total} total
      </summary>
      <dl className="grid gap-x-6 gap-y-2 px-3 pb-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
        {stages.map(([status, label]) => (
          <div className="flex flex-wrap justify-between gap-x-2" key={status}>
            <dt>{label}</dt>
            <dd className="font-medium tabular-nums">{byStatus[status] ?? 0}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}
