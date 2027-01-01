'use client'

import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { ModelInputModality } from '@/lib/models'
import type { PerformanceReport } from '@/lib/performance-analytics'
import { exclusion, recommendProvider } from '@/lib/provider-recommendation'
import { useMissionControl } from '@/store'

const control = 'min-h-11 min-w-0 max-w-full rounded-md border border-foreground/60 bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground'
const note = 'text-sm leading-relaxed text-foreground/80'
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })

function cost(value: number | null) {
  if (value === null) return 'Unknown'
  return value > 0 && value < 0.000001 ? '<$0.000001' : currency.format(value)
}

function time(seconds: number | null) {
  if (seconds === null) return 'Unknown'
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)} min`
  return `${(seconds / 3600).toFixed(1)} h`
}

function Results({ report }: { report: PerformanceReport }) {
  const [agent, setAgent] = useState(0)
  const [available, setAvailable] = useState<string[]>([])
  const [input, setInput] = useState<ModelInputModality>('text')
  const { metrics: m, completed, providers } = report
  const known = completed - m.unknown
  const rows = [
    ['Successful outcomes', known ? `${m.success} of ${known} known` : 'Unknown', `${m.unknown} unknown`],
    ['Retries', m.retrySamples ? m.retries : 'Unknown', `${m.retrySamples} tasks`],
    ['Intervention signals', m.interventions, `of ${completed} tasks`],
    ['Median time to completion', time(m.medianSeconds), `${m.latencySamples} measured`],
    ['Mean reported cost per completed task', cost(m.meanUsd), `${m.costSamples} priced`],
  ]
  return (
    <>
      <section aria-labelledby="outcome-title">
        <h2 id="outcome-title" className="text-xl font-semibold">{completed} of {report.total} tasks completed</h2>
        <p className={note}>Workspace tasks created from {new Date(report.start * 1000).toLocaleString()} to {new Date(report.now * 1000).toLocaleString()}.</p>
        {completed > 0 ? <>
          <dl className="mt-4 divide-y divide-border border-y border-border">
            {rows.map(([label, value, coverage]) => (
              <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
                <dt>{label}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-4 sm:text-right">
                  <strong className="font-medium">{value}</strong>
                  <span className={`${note} sm:w-32`}>{coverage}</span>
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-3">{m.failed} failed · {m.partial} partial · {m.abandoned} abandoned</p>
          <details className="mt-2">
            <summary className="min-h-11 cursor-pointer py-3 font-medium focus-visible:outline-2">How we count tasks</summary>
            <div className={`flex flex-col gap-2 ${note}`}>
              <p>Only tasks marked done contribute to the metrics. Time runs from creation to recorded completion, including queue time.</p>
              <p>A retry, recorded error, failed, partial or abandoned outcome flags a task once. This signal cannot confirm human intervention.</p>
              <p>Costs are self-reported. We match workspace, task ID, assigned agent ID and name, and require one run per attempt including retries. Unrecorded attempts or charges can make these estimates too low. Token logs are excluded to avoid double counting.</p>
              <p>{report.ambiguous} tasks had overlapping, repeated, unfinished, incomplete or invalid run records. We excluded them from cost and provider comparisons.</p>
            </div>
          </details>
        </> : <p className="mt-4">No completed tasks in this window. Try a longer period.</p>}
      </section>
      <section aria-labelledby="provider-title" className="flex min-w-0 flex-col gap-4">
        <div>
          <h2 className="text-lg font-semibold" id="provider-title">Provider comparison</h2>
          <p className={note}>{report.attributed} of {completed} completed tasks had runs tied to one catalog model. Confirm availability below for this comparison only. No live checks run.</p>
        </div>
        {providers.length === 0 ? <p>Insufficient evidence for a suggestion.</p> : <>
          <div className="flex flex-wrap gap-4">
            <label className="grid min-w-0 max-w-full gap-1">Agent preferences
              <select className={control} value={agent} onChange={event => { setAgent(Number(event.target.value)); setAvailable([]) }}>
                <option value="0">Choose an agent</option>
                {report.agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="grid min-w-0 gap-1">Required input
              <select className={control} value={input} onChange={event => { setInput(event.target.value as ModelInputModality); setAvailable([]) }}>
                <option value="text">Text</option><option value="image">Image</option><option value="video">Video</option>
              </select>
            </label>
          </div>
          <p role="status" className="font-medium">{recommendProvider(report, agent, input, available)}</p>
          <p className={note}>Missing attempts or charges can understate self-reported costs. Workloads may differ. Models need five tasks with known outcomes, time and reported cost. The latest linked run must have succeeded within 24 hours. We compare success rate first, then reported cost and time. Suggestions never change dispatch.</p>
          <ul className="divide-y divide-border border-y border-border">
            {providers.map(row => (
              <li key={row.name} className="grid gap-2 py-4 lg:grid-cols-[minmax(0,1.4fr)_2fr]">
                <div>
                  <h3 className="font-medium">{row.name}</h3>
                  {exclusion(row, input) ? <p className={note}>{exclusion(row, input)}</p> :
                    <label className="flex min-h-11 items-center gap-2">
                      <input type="checkbox" className="size-5 shrink-0" checked={available.includes(row.name)}
                        disabled={!report.agents.some(item => item.id === agent && !item.constraint)}
                        onChange={event => setAvailable(event.target.checked
                          ? [...available, row.name] : available.filter(name => name !== row.name))} />
                      <span>Available now<span className="sr-only"> for {row.name}</span></span>
                    </label>}
                </div>
                <dl className="grid gap-3 sm:grid-cols-3 sm:text-right">
                  <div><dt className={note}>Successes</dt><dd>{row.success} of {row.samples} · {row.unknown} unknown</dd></div>
                  <div><dt className={note}>Mean reported cost</dt><dd>{cost(row.meanUsd)} ({row.costSamples})</dd></div>
                  <div><dt className={note}>Median time</dt><dd>{time(row.medianSeconds)} ({row.latencySamples})</dd></div>
                </dl>
              </li>
            ))}
          </ul>
        </>}
      </section>
    </>
  )
}

export function PerformancePanel() {
  const user = useMissionControl(state => state.currentUser)
  return <WorkspacePerformance key={`${user?.id}-${user?.workspace_id}`} />
}

function WorkspacePerformance() {
  const [days, setDays] = useState('7')
  const [revision, setRevision] = useState(0)
  const [report, setReport] = useState<PerformanceReport | null>(null)
  const [failed, setFailed] = useState(false)
  const busy = !report && !failed

  useEffect(() => {
    const controller = new AbortController()
    apiFetch<PerformanceReport>(`/api/performance?days=${days}`, { signal: controller.signal, cache: 'no-store' })
      .then(data => { if (!controller.signal.aborted) setReport(data) })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [days, revision])

  function reload(value: string) {
    setFailed(false)
    setReport(null)
    setDays(value)
    setRevision(n => n + 1)
  }

  return (
    <div className="mx-auto max-w-5xl flex flex-col gap-8 p-4 text-sm tabular-nums [overflow-wrap:anywhere] sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Performance</h1>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-w-0 flex-wrap items-center gap-2">Created
            <select className={control} value={days} onChange={event => reload(event.target.value)}>
              <option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option>
            </select>
          </label>
          <button type="button" className={control} disabled={busy} onClick={() => reload(days)}>Refresh</button>
        </div>
      </header>
      {busy && <p role="status">Loading workspace performance</p>}
      {failed && <p role="alert">Couldn’t load workspace data. Check your access and refresh.</p>}
      {report && <Results report={report} />}
    </div>
  )
}
