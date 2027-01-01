'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api-client'
import { useSmartPoll } from '@/lib/use-smart-poll'
import { readySteps, type Command, type Mission, type MissionData } from '@/lib/missions/plan'
import { Dependencies } from './missions/dependencies'
import { Editor } from './missions/editor'

export function MissionsPanel() {
  const id = useSearchParams().get('mission')
  return <Workspace key={id ?? 'list'} id={id} />
}

function Workspace({ id }: { id: string | null }) {
  const router = useRouter()
  const [data, setData] = useState<MissionData>()
  const [editing, edit] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  const sequence = useRef(0)
  const pending = useRef(false)
  const mission = id === null ? undefined : data?.missions[0]

  async function refresh() {
    if (pending.current || editing) return
    const token = ++sequence.current
    try {
      const result = await apiFetch<MissionData>(id === null ? '/api/missions' : `/api/missions?id=${encodeURIComponent(id)}`)
      if (token !== sequence.current) return
      if (data && (data.workspace_id !== result.workspace_id || (mission && mission.version !== result.missions[0]?.version))) {
        setStale(true)
        return
      }
      setData(result)
      setStale(false)
    } catch {
      if (token === sequence.current) setStale(true)
    }
  }

  useSmartPoll(refresh, 15000, { enabled: !editing && !busy })

  async function save(command: Command) {
    if (!data || pending.current) return
    pending.current = true
    const token = ++sequence.current
    setBusy(true)
    setError('')
    try {
      const { mission: saved } = await apiFetch<{ mission: Mission }>('/api/missions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace_id: data.workspace_id, command }),
      })
      if (sequence.current !== token) return
      if (command.action === 'create') {
        router.push(`/missions?mission=${saved.id}`)
        return
      }
      setData({ ...data, missions: [saved] })
      edit(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed. Check the mission before retrying.')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  function beginEdit() {
    sequence.current++
    setError('')
    edit(true)
  }

  return <div className="@container mx-auto w-full max-w-4xl min-w-0 p-4 md:p-6 text-sm [overflow-wrap:anywhere] flex flex-col gap-5
    [&_button]:min-h-11 [&_button]:h-auto [&_button]:max-w-full [&_button]:whitespace-normal
    [&_a]:inline-flex [&_a]:items-center [&_a]:min-h-11 [&_a]:max-w-full
    [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-foreground">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-xl font-semibold">{id !== null ? <Link href="/missions">Missions</Link> : 'Missions'}</h1>
      {data?.canEdit && !editing && !stale && id === null && <Button onClick={beginEdit}>New mission</Button>}
    </header>
    {stale && <p role="alert">Mission data changed or could not be refreshed. <a className="underline" href={id === null ? '/missions' : `/missions?mission=${encodeURIComponent(id)}`}>Reload latest data</a></p>}
    {error && <p role="alert">{error}</p>}
    {!data && !stale && <p role="status">Loading missions…</p>}
    {data && <fieldset className="min-w-0" disabled={busy || stale} aria-busy={busy}>
      {editing ? <Editor data={data} mission={mission} save={save} cancel={() => { edit(false); setError('') }} />
        : mission ? <Detail mission={mission} save={save} canEdit={data.canEdit} beginEdit={beginEdit} />
        : id !== null ? <p>Mission unavailable in this workspace.</p>
        : <div>
          <p className="text-muted-foreground mb-3">{data.missions.length ? `Showing ${data.missions.length} most recent in this workspace` : 'No missions in this workspace.'}</p>
          <ul className="divide-y divide-border">{data.missions.map(m =>
            <li key={m.id}><Link className="w-full flex-wrap justify-between gap-2 py-3 hover:underline" href={`/missions?mission=${m.id}`}>
              <span className="font-medium">{m.goal}</span>
              <span className="text-muted-foreground tabular-nums">{m.status} · {m.completed}/{m.total} done</span>
            </Link></li>)}</ul>
        </div>}
    </fieldset>}
  </div>
}

function Detail({ mission, canEdit, save, beginEdit }: {
  mission: Mission; canEdit: boolean; save: (command: Command) => void; beginEdit: () => void
}) {
  const { id, version, revision, status, plan, completed, total, tasks } = mission
  const ready = readySteps(plan, tasks)
  const act = (action: 'approve' | 'start' | 'advance' | 'pause' | 'resume') => save({ action, id, version, revision })
  return <article className="flex flex-col gap-5">
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground">{plan.project.name} · Version {version} · {status}</p>
      <h2 className="text-lg font-medium">{plan.goal}</h2>
      <p className="tabular-nums">{completed} of {total} done · Budget target {plan.budgetUsd === null ? 'unknown' : `USD ${plan.budgetUsd}`} · Spend unknown</p>
      {mission.approved_by && <p>Approved by {mission.approved_by} for version {version}</p>}
      <p className="text-muted-foreground">Start creates ready tasks in the backlog. Assign them manually on the board. Pausing stops new tasks and leaves existing work unchanged.</p>
      {tasks.some(t => t.status === 'failed') && <p>Open the failed step on the task board to resolve it before continuing.</p>}
    </div>
    {canEdit && <div className="flex flex-wrap gap-2">
      {status === 'approved' && <Button onClick={() => act('start')}>Start version {version}{!tasks.length && ` · Create ${ready.length} ${ready.length === 1 ? 'task' : 'tasks'}`}</Button>}
      {(status === 'draft' || status === 'approved' || status === 'paused') && <Button variant="outline" onClick={beginEdit}>{tasks.length ? 'Change project' : 'Edit plan'}</Button>}
      {status === 'active' && ready.length > 0 && <Button onClick={() => act('advance')}>Create ready steps ({ready.length})</Button>}
      {status === 'active' && <Button variant="outline" onClick={() => act('pause')}>Pause mission</Button>}
      {status === 'paused' && <Button onClick={() => act('resume')}>Resume mission</Button>}
    </div>}
    <Dependencies mission={mission} />
    {canEdit && status === 'draft' && <div>
      <Button onClick={() => act('approve')}>Approve version {version}</Button>
      <p className="mt-2 text-muted-foreground">Approval records this plan. Start is a separate action.</p>
    </div>}
    {canEdit && status === 'active' && tasks.filter(t => t.status === null).map(t =>
      <Button key={t.task_id} variant="outline" onClick={() => save({ action: 'recover', id, version, revision, taskId: t.task_id })}>
        Replace missing task #{t.task_id} in backlog · Step {t.step_index + 1}
      </Button>)}
    <footer className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
      <span>Task board · Refreshes every 15 seconds while visible</span>
      <Link className="underline" href={`/activity?mission=${id}`}>Activity history</Link>
    </footer>
  </article>
}
