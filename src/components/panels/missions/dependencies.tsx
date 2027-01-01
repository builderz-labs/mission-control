import { useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { readySteps, type Mission } from '@/lib/missions/plan'

export function Dependencies({ mission }: { mission: Mission }) {
  const [selected, select] = useState(0)
  const [diagram, showDiagram] = useState(true)
  const { plan, tasks } = mission
  const ready = readySteps(plan, tasks)
  const rows = plan.steps.map((step, i) => {
    const task = tasks.find(t => t.step_index === i)
    const status = task ? task.status?.replaceAll('_', ' ') ?? 'Task unavailable'
      : ready.includes(i) ? 'No prerequisites left' : 'Waiting'
    return { ...step, task, status, owner: task?.assigned_to ?? step.agent?.name ?? 'Unassigned' }
  })
  const index = Math.min(selected, rows.length - 1)
  const current = rows[index]
  const lanes = [...new Set(rows.flatMap(row => row.after))]
  const width = lanes.length * 10 + 16
  return <section className="flex flex-col gap-3" aria-label="Dependencies">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Dependencies</h3>
      <Button variant="outline" onClick={() => showDiagram(!diagram)}>{diagram ? 'Show list' : 'Show diagram'}</Button>
    </div>
    <div className="overflow-x-auto">
      <div className="flex" style={diagram ? { minWidth: `calc(15rem + ${width}px)` } : undefined}>
        {diagram && <svg aria-hidden="true" className="shrink-0 self-stretch text-foreground" width={width}
          style={{ height: `${rows.length * 5}rem` }} viewBox={`0 0 ${width} ${rows.length * 80}`} preserveAspectRatio="none">
          {rows.map((row, i) => row.after.map(parent => {
            const x = 6 + lanes.indexOf(parent) * 10
            const y = 40 + i * 80
            return <path key={parent + '-' + i} fill="none" stroke="currentColor"
              strokeWidth={index === i || index === parent ? 2 : 1}
              d={`M${width} ${48 + parent * 80} H${x} V${y} H${width - 2} m-5 -5 l5 5 -5 5`} />
          }))}
        </svg>}
        <ol className="min-w-0 flex-1">
          {rows.map((row, i) => <li key={i} className={diagram ? 'flex h-20 items-center' : 'border-b border-border'}>
            <button type="button" aria-pressed={i === index} onClick={() => select(i)}
              onKeyDown={event => {
                const next = new Map([['ArrowDown', i + 1], ['ArrowUp', i - 1], ['Home', 0], ['End', rows.length - 1]]).get(event.key)
                if (next === undefined || !rows[next]) return
                event.preventDefault()
                event.currentTarget.closest('ol')?.querySelectorAll('button')[next]?.focus()
                select(next)
              }}
              className="w-full min-w-0 text-left px-3 py-2 hover:bg-muted aria-pressed:bg-secondary aria-pressed:border-l-2 aria-pressed:border-foreground focus-visible:-outline-offset-2">
              <span className={diagram ? 'block truncate' : 'block'}>{i + 1}. {row.title}</span>
              <span className={diagram ? 'block truncate text-muted-foreground' : 'block text-muted-foreground'}>
                {row.status} · {row.task?.assigned_to ? 'Assigned' : 'Proposed'} · {row.owner}
              </span>
              {!diagram && <span className="block">{row.after.length ? `After steps ${row.after.map(p => p + 1).join(', ')}` : 'Independent'}</span>}
            </button>
          </li>)}
        </ol>
      </div>
    </div>
    <div aria-live="polite" className="border-t border-border pt-3 flex flex-col gap-1">
      <h4 className="font-medium">Step {index + 1} · {current.title}</h4>
      <p>{current.status} · Proposed agent {current.agent?.name ?? 'unknown'}</p>
      {current.after.map(p => <p key={p}>From step {p + 1} · {rows[p].owner} → {current.owner}</p>)}
      {current.task && (current.task.status
        ? <p>Board assignment · {current.task.assigned_to ?? 'Unassigned'} · <Link className="underline" href={`/tasks?taskId=${current.task.task_id}`}>Open task #{current.task.task_id}</Link></p>
        : <p>Task #{current.task.task_id} is missing. An operator can replace it while the mission is active.</p>)}
    </div>
  </section>
}
