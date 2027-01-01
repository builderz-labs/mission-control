'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import { ActivityReplay, navigateReplay, replayQuery } from './activity-replay'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { useMissionControl } from '@/store'
import { apiFetch } from '@/lib/api-client'
import { useSmartPoll } from '@/lib/use-smart-poll'

interface Activity {
  id: number
  type: string
  entity_type: string
  entity_id: number
  actor: string
  description: string
  data?: {
    status?: string
    verdict?: string
    oldValues?: { status?: string; assigned_to?: string }
    newValues?: { status?: string; assigned_to?: string }
  }
  created_at: number
  entity?: {
    type: string
    id?: number
    title?: string
    name?: string
    status?: string
    content_preview?: string
    task_title?: string
  }
}

interface SessionInfo {
  id: string
  key: string
  kind: string
  age: string
  model: string
  tokens: string
  active: boolean
}

const selectClass = 'mt-1 block w-full min-h-11 rounded-md border border-border bg-surface-2 px-2 text-sm focus-visible:outline-2'

function formatRelativeTime(timestamp: number, now: number) {
  const diffMs = now - timestamp * 1000
  const diffMinutes = Math.floor(diffMs / (1000 * 60))
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60))
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))

  if (diffMs < -60000) return 'Future timestamp'
  if (diffMinutes < 1) return 'Just now'
  if (diffMinutes < 60) return `${diffMinutes}m ago`
  if (diffHours < 24) return `${diffHours}h ago`
  return `${diffDays}d ago`
}

const eventDay = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

function groupByDay(activities: Activity[]): Record<string, Activity[]> {
  const groups: Record<string, Activity[]> = {}
  for (const act of activities) {
    const day = eventDay.format(act.created_at * 1000)
    if (!groups[day]) groups[day] = []
    groups[day].push(act)
  }
  return groups
}

const eventTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function readable(value: string) {
  return value.replaceAll('_', ' ')
}

function eventLabel({ type, data }: Activity) {
  switch (type) {
    case 'assignment':
    case 'task_assigned':
    case 'task_auto_routed':
      return 'Assigned'
    case 'task_dispatched':
      return 'Dispatch requested'
    case 'task_dispatch_failed':
      return 'Dispatch failed'
    case 'task_agent_completed':
      return 'Agent finished · awaiting review'
    case 'pipeline_started':
      return 'Pipeline started'
    case 'quality_review':
    case 'aegis_review': {
      const verdict = type === 'quality_review' ? data?.status : data?.verdict
      if (verdict === 'approved' || verdict === 'rejected') return `Review ${verdict}`
      break
    }
    case 'task_updated': {
      const before = data?.oldValues
      const after = data?.newValues
      if (before?.status && typeof after?.status === 'string' && after.status && before.status !== after.status) {
        return `Status changed to ${readable(after.status)}`
      }
      if (before && after?.assigned_to && before.assigned_to !== after.assigned_to) return 'Assigned'
    }
  }
  return readable(type)
}

function ActivityRow({ activity, now }: { activity: Activity; now: number }) {
  const t = useTranslations('activityFeed')
  const { entity, data, created_at } = activity
  const name = entity?.title || entity?.name || entity?.task_title
  const date = new Date(created_at * 1000)
  return (
    <li className="flow-root py-2 text-sm text-foreground [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <strong className="font-semibold">
          {readable(activity.entity_type)} #{activity.entity_id}{name && ` · ${name}`}
        </strong>
        <span className="font-medium">{eventLabel(activity)}</span>
        <span>{activity.actor}</span>
        <time className="sm:ml-auto text-xs tabular-nums" dateTime={date.toISOString()}>
          {eventTime.format(date)} · {formatRelativeTime(created_at, now)}
        </time>
      </div>
      <p>{activity.description}</p>
      {(activity.entity_type === 'task' || activity.entity_type === 'mission') && activity.entity_id > 0 && (
        <button
          className="float-right min-h-11 px-2 text-xs underline underline-offset-2 focus-visible:outline-2 sm:min-h-6"
          onClick={(event) => {
            event.currentTarget.focus()
            navigateReplay(activity.entity_type === 'task' ? 'task' : 'mission', activity.entity_id)
          }}
        >
          Replay {activity.entity_type} #{activity.entity_id}
        </button>
      )}
      {entity?.content_preview && <blockquote>{entity.content_preview}</blockquote>}
      {data && Object.keys(data).length > 0 && (
        <details>
          <summary className="w-fit min-h-11 sm:min-h-6 content-center cursor-pointer text-xs underline underline-offset-2 focus-visible:outline-2">
            {t('showDetails')}
          </summary>
          <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-surface-1 p-2 text-xs">
            {JSON.stringify(data, null, 2)}
          </pre>
        </details>
      )}
    </li>
  )
}

// ── Main Component ──────────────────────────────
export function ActivityFeedPanel() {
  const params = useSearchParams()
  const query = replayQuery(new URLSearchParams(params?.toString()))
  // A direct replay link does not bootstrap the unrelated feed or sessions.
  const [feedOpened, setFeedOpened] = useState(!query)
  useEffect(() => { if (!query) setFeedOpened(true) }, [query])
  return (
    <>
      {feedOpened && <ActivityFeed paused={!!query} />}
      {query && <ActivityReplay key={query} query={query} />}
    </>
  )
}

function ActivityFeed({ paused }: { paused: boolean }) {
  const t = useTranslations('activityFeed')
  const { agents } = useMissionControl()

  const [activities, setActivities] = useState<Activity[]>([])
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(0)
  const [lastRefresh, setLastRefresh] = useState<number>()
  const [now, setNow] = useState(Date.now)
  const [selectedAgent, setSelectedAgent] = useState('')
  const [filter, setFilter] = useState({ type: '', limit: 50 })
  const [activityTypes, setActivityTypes] = useState<string[]>([])
  const limit = filter.limit
  const isAgentView = selectedAgent !== ''

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  function resetPage() {
    setPage(0)
    setTotal(0)
  }

  const params = new URLSearchParams({ limit: String(limit) })
  if (selectedAgent) {
    params.set('actor', selectedAgent)
    params.set('offset', String(page * limit))
  }
  if (filter.type) params.set('type', filter.type)
  const query = params.toString()
  const pending = useRef<AbortController | null>(null)
  const cursor = useRef<number | undefined>(undefined)

  const fetchActivities = useCallback(async (incremental = false) => {
    // Smart polling also fires on mount. Share the in-flight request.
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    const started = Date.now()
    const since = incremental && !isAgentView && cursor.current
    try {
      const url = `/api/activities?${query}${since ? `&since=${since}` : ''}`
      const response = await fetch(url, { signal: controller.signal })
      if (!response.ok) throw new Error('Failed to fetch activities')
      const data: { activities: Activity[]; total: number } = await response.json()
      if (controller.signal.aborted) return
      const rows = data.activities
      setActivityTypes((types) => Array.from(new Set([...types, ...rows.map((row) => row.type)])).sort())
      if (since) {
        setActivities((prev) => {
          const ids = new Set(prev.map((row) => row.id))
          const added = rows.filter((row) => !ids.has(row.id))
          return added.length ? [...added, ...prev].slice(0, limit) : prev
        })
      } else {
        setActivities(rows)
        setTotal(data.total)
      }
      // The API compares whole seconds with >. Overlap the request boundary.
      cursor.current = Math.floor(started / 1000) - 1
      setLastRefresh(Date.now())
      setNow(Date.now())
      setError(null)
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'An error occurred')
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null
        setLoading(false)
      }
    }
  }, [query, isAgentView, limit])

  useEffect(() => {
    setActivities([])
    setLoading(true)
    setError(null)
    setLastRefresh(undefined)
    cursor.current = undefined
    void fetchActivities()
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [fetchActivities])

  useSmartPoll(() => fetchActivities(true), 30000, { enabled: autoRefresh && !paused, pauseWhenSseConnected: true })

  // ── Fetch sessions (for agent sidebar) ────────
  const fetchSessions = useCallback(async () => {
    try {
      const data = await apiFetch<{ sessions?: SessionInfo[] }>('/api/sessions')
      setSessions(data.sessions || [])
    } catch {
      /* silent */
    }
  }, [])

  useEffect(() => {
    fetchSessions()
  }, [fetchSessions])

  // ── Derived data ──────────────────────────────
  const agentSessions = sessions.filter((s) => selectedAgent && s.key.includes(selectedAgent))
  const selectedAgentData = agents.find((a) => a.name === selectedAgent)
  const totalPages = Math.ceil(total / limit)
  const groupedByDay = isAgentView ? groupByDay(activities) : {}

  return (
    <div className="h-full min-w-0 overflow-y-auto text-foreground [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <h2 className="mr-auto text-xl font-bold">{t('title')}</h2>
        <Button size="sm" className="min-h-11 text-foreground" variant="secondary"
          aria-pressed={autoRefresh} onClick={() => setAutoRefresh(!autoRefresh)}>
          {autoRefresh ? t('live') : t('paused')}
        </Button>
        <Button size="sm" className="min-h-11" onClick={() => fetchActivities()}>
          {t('refresh')}
        </Button>
      </div>
      <div className="flex flex-wrap items-end gap-3 border-y border-border bg-surface-1 px-4 py-3 text-xs">
        <label className="min-w-0 grow basis-40">
          {t('filterAgent')}
          <select className={selectClass} value={selectedAgent}
            onChange={(e) => {
              setSelectedAgent(e.target.value)
              resetPage()
            }}>
            <option value="">{t('filterAll')}</option>
            {agents.map((agent) => <option key={agent.name}>{agent.name}</option>)}
          </select>
        </label>
        <label className="min-w-0 grow basis-48">
          {t('filterType')}
          <select className={selectClass} value={filter.type}
            onChange={(e) => {
              setFilter({ ...filter, type: e.target.value })
              resetPage()
            }}>
            <option value="">{t('allTypes')}</option>
            {activityTypes.map((type) => <option key={type} value={type}>{readable(type)}</option>)}
          </select>
        </label>
        <label className="min-w-0 basis-24">
          {t('filterLimit')}
          <select className={selectClass} value={limit}
            onChange={(e) => {
              setFilter({ ...filter, limit: Number(e.target.value) })
              resetPage()
            }}>
            {[25, 50, 100, 200].map((size) => <option key={size}>{size}</option>)}
          </select>
        </label>
        <div className="grow py-1 text-right" role="status">
          {lastRefresh && (
            <>
              <p>{isAgentView
                ? t('footerAgentEvents', { total, agent: selectedAgent })
                : t('footerShowing', { count: activities.length, filtered: filter.type ? ` ${t('filtered')}` : '' })}</p>
              <p>{t('lastUpdated', { time: eventTime.format(lastRefresh) })}</p>
            </>
          )}
        </div>
      </div>
      {error && <p role="alert" className="mx-4 mt-3 text-sm">{error}</p>}

      {isAgentView && (totalPages > 1 || page > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-2">
          <Button
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            aria-disabled={page === 0}
            className="min-h-11 text-foreground aria-disabled:opacity-60"
            variant="ghost"
            size="sm"
          >
            {t('newer')}
          </Button>
          <span className="text-xs">{t('pageOf', { page: page + 1, total: totalPages })}</span>
          <Button
            onClick={() => { if (page + 1 < totalPages) setPage(page + 1) }}
            aria-disabled={page + 1 >= totalPages}
            className="min-h-11 text-foreground aria-disabled:opacity-60"
            variant="ghost"
            size="sm"
          >
            {t('older')}
          </Button>
        </div>
      )}

      {/* Content */}
      <div className="px-4 py-2">
        {loading && activities.length === 0 ? (
          <div className="flex items-center justify-center h-32">
            <Loader variant="inline" label={t('loadingActivities')} />
          </div>
        ) : error && !activities.length ? null : activities.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-foreground">
            <svg
              width="24"
              height="24"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              className="mb-2"
            >
              <path d="M2 4h12M2 8h8M2 12h10" />
            </svg>
            <p className="text-sm">{t('noActivities')}</p>
            <p className="text-xs mt-1">
              {selectedAgent ? t('noActivityForAgent', { agent: selectedAgent }) : t('tryAdjustingFilters')}
            </p>
          </div>
        ) : isAgentView ? (
          /* ── Agent-grouped view with sidebar ─── */
          <div className="grid lg:grid-cols-3 gap-4">
            {/* Agent info sidebar */}
            <div className="min-w-0 lg:col-span-1 space-y-3">
              {selectedAgentData && (
                <div className="rounded-lg border border-border p-4 space-y-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-primary/20 flex items-center justify-center">
                      <span className="text-sm font-bold text-primary">
                        {selectedAgentData.name.slice(0, 2).toUpperCase()}
                      </span>
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-foreground">{selectedAgentData.name}</p>
                      <p className="text-xs text-muted-foreground">{selectedAgentData.role}</p>
                    </div>
                  </div>

                  <div className="space-y-2 text-xs">
                    <div className="flex flex-wrap gap-1 justify-between">
                      <span className="text-muted-foreground">{t('agentStatus')}</span>
                      <span
                        className={`font-medium ${
                          selectedAgentData.status === 'busy'
                            ? 'text-green-400'
                            : selectedAgentData.status === 'idle'
                              ? 'text-yellow-400'
                              : selectedAgentData.status === 'error'
                                ? 'text-red-400'
                                : 'text-muted-foreground'
                        }`}
                      >
                        {selectedAgentData.status}
                      </span>
                    </div>
                    {selectedAgentData.last_seen && (
                      <div className="flex flex-wrap gap-1 justify-between">
                        <span className="text-muted-foreground">{t('lastSeen')}</span>
                        <span className="text-foreground font-mono-tight">
                          {formatRelativeTime(selectedAgentData.last_seen, now)}
                        </span>
                      </div>
                    )}
                    {selectedAgentData.last_activity && (
                      <div className="flex flex-wrap gap-1 justify-between">
                        <span className="text-muted-foreground">{t('lastAction')}</span>
                        <span
                          className="text-foreground truncate max-w-[140px]"
                          title={selectedAgentData.last_activity}
                        >
                          {selectedAgentData.last_activity}
                        </span>
                      </div>
                    )}
                    {selectedAgentData.taskStats && (
                      <>
                        <div className="border-t border-border pt-2 mt-2" />
                        <div className="flex flex-wrap gap-1 justify-between">
                          <span className="text-muted-foreground">{t('tasksAssigned')}</span>
                          <span className="text-foreground">{selectedAgentData.taskStats.assigned}</span>
                        </div>
                        <div className="flex flex-wrap gap-1 justify-between">
                          <span className="text-muted-foreground">{t('inProgress')}</span>
                          <span className="text-foreground">{selectedAgentData.taskStats.in_progress}</span>
                        </div>
                        <div className="flex flex-wrap gap-1 justify-between">
                          <span className="text-muted-foreground">{t('completed')}</span>
                          <span className="text-foreground">{selectedAgentData.taskStats.completed}</span>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}

              {agentSessions.length > 0 && (
                <div className="rounded-lg border border-border p-4">
                  <h4 className="text-xs font-semibold text-foreground mb-2">{t('activeSessions')}</h4>
                  <div className="space-y-2">
                    {agentSessions.map((s) => (
                      <div key={s.id} className="text-xs space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${s.active ? 'bg-green-500' : 'bg-muted-foreground/30'}`}
                          />
                          <span className="font-mono-tight text-foreground truncate">{s.kind}</span>
                        </div>
                        <div className="flex flex-wrap gap-3 text-muted-foreground pl-3">
                          <span>{s.model}</span>
                          <span>{s.tokens} tokens</span>
                          <span>{s.age}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Day-grouped timeline */}
            <div className="min-w-0 lg:col-span-2">
              <div className="space-y-4">
                {Object.entries(groupedByDay).map(([day, dayActivities]) => (
                  <div key={day}>
                    <div className="flex items-center gap-2 mb-2">
                      <span className="text-xs font-semibold">{day}</span>
                      <span className="flex-1 h-px bg-border" />
                      <span className="text-xs">{t('events', { count: dayActivities.length })}</span>
                    </div>
                    <ol className="divide-y divide-border">
                      {dayActivities.map((act) => (
                        <ActivityRow key={act.id} activity={act} now={now} />
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <ol className="divide-y divide-border">
            {activities.map((activity) => (
              <ActivityRow key={activity.id} activity={activity} now={now} />
            ))}
          </ol>
        )}
      </div>
    </div>
  )
}
